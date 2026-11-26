# Baselines for judging whether a VLM answer is reliable (to compare against the mirror test)

Setting the notes are written for: Qwen2.5-VL-3B/7B on HF transformers, greedy decoding, one answer = one bounding box written as text (1.6-2.8 s per answer). The mirror test gates identity votes: every other frame is mirrored, and two consecutive answers from opposite views must pick the same object. It costs no extra queries. Research date: 2026-11-25. Items marked "(from prior knowledge, not re-fetched this session)" are standard, well-known papers whose bibliographic details I am confident of but did not re-open; their specific numbers are deliberately not quoted.

## 1. Token-probability / logit confidence (sequence likelihood, entropy of coordinate tokens; VLM calibration; confidence for grounding outputs)

### Takeaway
Logprobs are close to free on an HF server (`output_scores=True`) and work well for short categorical answers. For box outputs they are a weak signal: a 2026 study on Qwen3-VL-8B found coordinate tokens become "near-deterministic once the model commits", and last-token logprob gave only 69.0 hallucination AUROC (57.4 on Gemma-4). Only the first coordinate digit carries much signal. Logprobs also measure how sure the model is, not whether it is biased, so a model that confidently prefers the right-hand ball scores high on its wrong answers.

### Cited Findings
- **Shalam, Ben Baruch, Ben Cohen, Remez (Amazon), "Propose and Attend: Training-free MLLM Grounding Confidence via Multi-Token Localized Attention", arXiv 2607.05978, July 2026 (preprint, no venue).**
  - Per-prediction hallucination AUROC on COCO val2017:

    | Score | Qwen3-VL-8B | Gemma-4 E4B |
    |---|---|---|
    | last_logp | 69.0 | 57.4 |
    | InternalConf | 69.0 | 57.4 |
    | GLSim | 70.8 | 59.1 |
    | ContextualLens | 68.1 | 50.0 |
    | SVAR | 82.3 | 67.1 |
    | Their MTLA (attention summed inside the claimed box) | 89.0 | 75.2 |

  - On video grounding (Charades-STA / QVHighlights), last_logp was 52.7 / 58.1 and MTLA was 66.8 / 80.0.
  - The authors say token logprobs are "nearly uninformative" and that "coordinate tokens become near-deterministic once the model commits."
  - Their Appendix B: the first coordinate digit has the lowest probability and is the most predictive, while later digits and the label are near-deterministic. Section 4.2: "highly likely coordinate tokens may still describe unsupported objects."
  - Costs: MTLA needs attention maps, which means an extra eager-attention forward pass (FlashAttention does not expose attention weights). Its headline setting also uses N=16 stochastic rollouts.
  - Known bias: attention sums favour large regions, so small objects score lower.
  - Qwen2.5-VL itself was not tested.
  - Inconsistencies in the paper: the abstract says "88B" while the experiments use an 8B model, and some appendix AP values do not match Table 3.
  - [arXiv 2607.05978](https://arxiv.org/abs/2607.05978)
- **DetPO, arXiv 2603.23455 (2026): ask a yes/no verification question per box.** It scores each proposed box with the normalised probability of the "yes" token. This is a second query per box, but the answer is a single token, so the logprob is meaningful. It also notes that closed models (e.g. Gemini 3 Pro) do not expose token probabilities. — [arXiv 2603.23455](https://arxiv.org/html/2603.23455v1)
- **"Calibrating Uncertainty Quantification of Multi-Modal LLMs using Grounding", arXiv 2505.03788 (2025).** It grounds the MLLM's answer to boxes with a separate grounding model. That model's temperature-scaled confidence then adjusts the overall confidence. Tested on LLaVA-Med and LLaVA on Slake and VQA. Needs a second model. — [arXiv 2505.03788](https://arxiv.org/pdf/2505.03788)
- **Ferdous, "Small VLMs Know When They Are Wrong But Cannot Say So", arXiv 2607.22034 (July 2026; single independent author).**
  - Setup: Qwen2-VL-2B, greedy decoding, 4-option multiple choice on 100 Food101 items, 19 degradation conditions, 3,800 predictions.
  - Internal confidence is the mean emitted-token probability, which needs no extra forward pass.
  - It detected errors with AUROC 0.92-0.99. On clean images: 0.92 [0.86, 0.97] versus verbalized 0.49 [0.47, 0.51].
  - Caveats: the 0.99 values come from high-accuracy conditions with very few errors, the abstract and table ranges disagree, and about 100 items per condition gives wide intervals.
  - This supports logprobs for **categorical** answers, not for boxes.
  - [arXiv 2607.22034](https://arxiv.org/html/2607.22034)
- **Kostumov et al., "Uncertainty-Aware Evaluation for Vision-Language Models", arXiv 2402.14418 (2024).** Over 20+ VLMs on multiple-choice VQA, model uncertainty is not aligned with accuracy, and more accurate models can have higher uncertainty. — [arXiv 2402.14418](https://arxiv.org/abs/2402.14418)
- **Khan & Fu, CVPR 2024.** A large VLM's confidence can flag what it does not know in-distribution. That ability "is severely degraded for out-of-distribution and adversarial visual questions", where confidence scores alone do not work well. — [CVPR 2024 paper](https://openaccess.thecvf.com/content/CVPR2024/papers/Khan_Consistency_and_Uncertainty_Identifying_Unreliable_Responses_From_Black-Box_Vision-Language_Models_CVPR_2024_paper.pdf)
- **LLM background (from prior knowledge, not re-fetched this session):**
  - Kadavath et al., "Language Models (Mostly) Know What They Know", arXiv 2207.05221 (Anthropic, 2022). Large LMs are fairly well calibrated on well-formatted multiple choice, and a self-evaluated P(True) needs one extra query. — [arXiv 2207.05221](https://arxiv.org/abs/2207.05221)
  - Guo et al., "On Calibration of Modern Neural Networks", ICML 2017. Modern networks are overconfident, and temperature scaling is the standard post-hoc fix. — [arXiv 1706.04599](https://arxiv.org/abs/1706.04599)
- **HF transformers mechanics.**
  - Pass `generate(..., output_scores=True, return_dict_in_generate=True)`, then `model.compute_transition_scores(out.sequences, out.scores, normalize_logits=True)`. This gives the log-probability of each generated token.
  - `out.scores` holds the full per-step (processed) logits. The helper just picks out the chosen tokens. With beam search you must also pass `beam_indices`.
  - Summed transition scores matched generate's `sequences_scores` in a forum check.
  - [HF forum announcement](https://discuss.huggingface.co/t/announcement-generation-get-probabilities-for-generated-output/30075); [HF generation utils docs](https://huggingface.co/docs/transformers/v4.44.2/en/internal/generation_utils)
- **Qwen2.5-VL output format.** Grounding uses absolute pixel coordinates in the resized image, in JSON such as `{"bbox_2d": [x1, y1, x2, y2], "label": ...}`. — [Qwen2.5-VL Technical Report, arXiv 2502.13923 (Feb 2025)](https://arxiv.org/abs/2502.13923); [Qwen2.5-VL blog](https://qwenlm.github.io/blog/qwen2.5-vl)
- **Qwen tokenizer digits (from prior knowledge, not re-fetched this session).** The Qwen tokenizer splits numbers into single digits, so a coordinate like 412 is 3 tokens. — [Qwen Technical Report, arXiv 2309.16609](https://arxiv.org/abs/2309.16609)

### Inferences
- **What to use as a logprob baseline.** The natural version for us is a target-vs-other choice signal, not a whole-sequence likelihood. Three options:
  - (a) The log-probability of the leading digit(s) of x1, which is where the two balls differ.
  - (b) The probability mass on each ball's x-range at the first x digit: the top-k alternatives in `out.scores` at that step.
  - (c) A forced single-token reformulation ("left or right ball?" / "A or B") scored by logits.

  Option (b) uses the full softmax at one step, so it is a direct "which ball, and how sure" margin at zero extra queries.
- **Logprobs and position bias.** A systematic position bias raises the probability of the biased choice. A confident-but-biased answer therefore passes a logprob gate. Logprob gating should complement mirror consistency, not substitute for it. The mirror test is the only one of the two that is sensitive to a consistent left/right preference.
- **Greedy decoding does not block this.** Greedy decoding still produces `out.scores`, so no change of decoding is needed.

### Gaps
- I found no published study of coordinate-token confidence specifically for Qwen2.5-VL, and none for two-instance disambiguation (pick one of two identical objects).
- I found no study of how the 2x upscaled crop changes calibration.
- The "Calibrating multimodal LLMs" item named in the brief was not located as a distinct paper. The closest matches are 2505.03788 and Kostumov 2024 above.

## 2. Verbalized confidence (asking the model how sure it is)

### Takeaway
Verbalized confidence is the weakest baseline. VLMs and LLMs state high, near-constant confidence (around 0.87-0.90 in one Qwen2-VL study) that is close to chance at separating right from wrong answers (AUROC around 0.5). It also needs either an extra query or a longer answer.

### Cited Findings
- **Groot & Valdenegro-Toro, "Overconfidence is Key", TrustNLP Workshop @ NAACL 2024.** Applied verbalized uncertainty to VQA with GPT-4V and Gemini Pro Vision. Both were overconfident, and GPT-4V was closer to the calibration diagonal. — [ACL Anthology 2024.trustnlp-1.13](https://aclanthology.org/2024.trustnlp-1.13/); [arXiv 2405.02917](https://arxiv.org/abs/2405.02917)
- **Ferdous 2026 (Qwen2-VL-2B).** Verbalized-confidence error-detection AUROC was typically about 0.50 (abstract range 0.39-0.75), with mean stated confidence 0.87-0.90 in every condition. The author notes the template may partly cause the near-constant 0.90. SmolVLM mostly could not produce a parseable confidence (1 of 5 pilot attempts). — [arXiv 2607.22034](https://arxiv.org/html/2607.22034)
- **Calibration through Semantic Perturbation (CSP), arXiv 2504.14848 (2025).** Reports that most VLMs give high verbalized confidence to wrong object-level answers. Its fix requires fine-tuning. — [arXiv 2504.14848](https://arxiv.org/abs/2504.14848)
- **"The Mirage of Calibrated Confidence", arXiv 2609.18453 (Sept 2026).** Verbalized confidence in VLMs barely changes when the reasoning trace is altered, and calibration training can widen that disconnect. ECE and AUROC miss the problem. — [arXiv 2609.18453](https://arxiv.org/abs/2609.18453)
- **Hallucination-Aware Calibration (medical VLMs).** Systematic overconfidence was found, and no prompting strategy out of 8+ consistently improved calibration. — [project page](https://jiyoungbyun.github.io/vlm-hac/)
- **LLM background (from prior knowledge, not re-fetched this session).** Their results are summarised qualitatively only, with no numbers:
  - Xiong et al., "Can LLMs Express Their Uncertainty?", ICLR 2024. LLMs are overconfident when verbalizing, often stating 80-100% in multiples of 5. Combining sampling consistency with verbalized scores helps. — [arXiv 2306.13063](https://arxiv.org/abs/2306.13063)
  - Tian et al., "Just Ask for Calibration", EMNLP 2023. For RLHF chat models, verbalized confidence can be better calibrated than their token probabilities. — [arXiv 2305.14975](https://arxiv.org/abs/2305.14975)
  - Lin, Hilton & Evans, "Teaching Models to Express Their Uncertainty in Words", TMLR 2022. Needs fine-tuning. — [arXiv 2205.14334](https://arxiv.org/abs/2205.14334)

### Inferences
- Verbalized confidence carries no information about the model's own position bias, since the model does not know it has one. For a 3B model it is also likely to be unparseable or constant.
- It costs about +1 query (or extra output tokens) per answer, roughly +0.3-2.8 s. It is a cheap "straw-man" baseline that is worth including only for completeness.

### Gaps
- I found no verbalized-confidence study for grounding/box outputs.
- I found no verbalized-confidence study for Qwen2.5-VL specifically.

## 3. Self-consistency by repeated sampling (self-consistency, semantic entropy, sampled-box variance) and whether it detects position bias

### Takeaway
Sampling K answers and measuring their agreement (or the spread of the boxes) is the standard strong black-box baseline. GUI grounding has adopted it as spatial voting. It costs about K forward passes. By design it only catches random ("confabulation") errors, not a consistent bias: a model that always picks the right-hand ball will agree with itself.

### Cited Findings
- **Self-consistency, majority vote.** Wang et al., "Self-Consistency Improves Chain of Thought Reasoning in Language Models", ICLR 2023 (from prior knowledge, not re-fetched this session). Sample diverse outputs and take the majority answer. The agreement rate doubles as a confidence. — [arXiv 2203.11171](https://arxiv.org/abs/2203.11171)
- **Semantic entropy (Kuhn, Gal, Farquhar, ICLR 2023).** Cluster sampled answers by meaning and take the entropy over clusters. — [arXiv 2302.09664](https://arxiv.org/abs/2302.09664) (from prior knowledge, not re-fetched this session)
- **Semantic entropy in Nature (Farquhar, Kossen, Kuhn, Gal, Nature 630(8017):625-630, June 2024, doi 10.1038/s41586-024-07421-0).**
  - It targets "a subset of hallucinations—confabulations—which are arbitrary and incorrect generations", computing "uncertainty at the level of meaning rather than specific sequences of words."
  - The AUROC tables could not be retrieved: the Nature and PMC pages blocked automated fetch.
  - [Nature](https://www.nature.com/articles/s41586-024-07421-0); [OATML summary](https://oatml.cs.ox.ac.uk/publications/202406_FarquharKossenKuhn_HallucinatingLLMs.html)
- **SelfCheckGPT (Manakul et al., EMNLP 2023).** Sampling-based black-box consistency checking. — [arXiv 2303.08896](https://arxiv.org/abs/2303.08896) (from prior knowledge, not re-fetched this session)
- **VL-Uncertainty (Zhang, Zhang, Zheng, arXiv 2411.11919, Nov 2024).** For VLMs, it replaces plain temperature sampling with semantically equivalent prompt perturbations: LLM rephrasings of the question and image blurring. It then computes semantic-cluster entropy. It reports that a re-implemented semantic-entropy baseline using plain temperature sampling captured VLM uncertainty poorly. It was tested on 10 LVLMs over MM-Vet, LLaVABench, MMMU and ScienceQA. — [arXiv 2411.11919](https://arxiv.org/abs/2411.11919); [project page](https://vl-uncertainty.github.io)
- **Sampled-box voting for grounding: GUI-RC (Du et al., arXiv 2508.05615; AAAI 2026).** Sample several box predictions with temperature, rasterise them onto a voting grid, and take the largest top-vote region. The premise: regions that "consistently appear across different outputs" indicate higher confidence. Without training it adds +2-3% accuracy on ScreenSpot. — [arXiv 2508.05615](https://arxiv.org/abs/2508.05615); [AAAI](https://ojs.aaai.org/index.php/AAAI/article/view/40314)
- **Related GUI work (2026).** SafeGround (arXiv 2602.02419) calibrates uncertainty from multiple stochastic samples for selective grounding. UI-Zoomer (arXiv 2604.14113) combines spatial consensus with token confidence. — [arXiv 2602.02419](https://arxiv.org/pdf/2602.02419v2); [arXiv 2604.14113](https://arxiv.org/html/2604.14113)
- **MTLA (above) also used N=16 stochastic rollouts** and treats self-consistency voting as a baseline family. — [arXiv 2607.05978](https://arxiv.org/abs/2607.05978)

### Inferences
- **Position bias.** A systematic preference (e.g. "always the right-hand ball") gives low entropy and unanimous samples. Sampling consistency would mark these as high-confidence answers. This follows from how the method is built (it measures dispersion only), and it matches the Nature paper scoping itself to "arbitrary" errors.
- **The mirror test is a different kind of check.** It changes the input in a way that should flip a biased answer but not a correct one. Sampling changes only the decoder's randomness.
- **Cost for us.**
  - Greedy decoding is required for our deterministic answer, so sampling means extra generations at T>0: roughly K×(1.6-2.8) s if run sequentially.
  - With `num_return_sequences=K` in one batched `generate`, wall time grows sub-linearly on a GPU. However, HF expands inputs before prefill, so the image tokens are processed K times. The batch costs memory but parallelises.
  - Rough guess, unmeasured: K=5 batched is about 1.5-3× single-answer latency.
- **A sampled-box variant suited to us.** Sample K boxes and take the fraction whose centre falls on the target ball versus the other ball. That is a two-class vote share, cheaper to interpret than general semantic clustering.

### Gaps
- I found no paper that tests explicitly whether sampling-based uncertainty detects a systematic positional bias in VLM grounding. The "no" answer above is reasoned, not measured.
- AUROC values for semantic entropy were not retrieved because Nature and PMC blocked automated fetch.

## 4. Ensembles: multiple models, cross-model agreement, prompt ensembles, test-time augmentation (TTA)

### Takeaway
Ensembles catch errors when the members' errors are uncorrelated. They cost one full query per member, or a second GPU-resident model. Ensembles of the same model over different prompts share that model's biases. A horizontal-flip TTA ensemble is exactly the mirror test done synchronously: two queries on the same frame instead of one query per frame across consecutive frames.

### Cited Findings
- **Deep ensembles (from prior knowledge, not re-fetched this session).** Lakshminarayanan, Pritzel & Blundell, "Simple and Scalable Predictive Uncertainty Estimation using Deep Ensembles", NeurIPS 2017. This is the canonical ensemble-uncertainty baseline, and it needs several independently trained models. — [arXiv 1612.01474](https://arxiv.org/abs/1612.01474)
- **Rephrasing ensembles.** Khan & Fu (CVPR 2024) measure how often a VLM's answer stays the same across rephrased questions generated by a smaller proxy model. This needs no held-out set and no retraining, but costs one query per rephrasing. — [arXiv 2404.10193](https://arxiv.org/abs/2404.10193)
- **Image-perturbation ensembles.** VL-Uncertainty perturbs both the prompt (rephrasing) and the image (blur), so it is a prompt-plus-augmentation ensemble with cluster entropy on top. — [arXiv 2411.11919](https://arxiv.org/abs/2411.11919)
- **A second model as checker.** 2505.03788 uses a separate grounding model to calibrate the main MLLM. — [arXiv 2505.03788](https://arxiv.org/pdf/2505.03788)
- **Horizontal flip as a perturbation.** Used by the MIRAGE benchmark (arXiv 2505.10604) to test whether models internalise spatial relations. Also used in "Investigating Spatial Attention Bias in VLMs" (arXiv 2512.18231, Dec 2025), which pairs images with their horizontal flips to separate positional from content effects. That study found a consistent left-to-right processing preference across seven open VLMs, persisting even in an Arabic-finetuned model. — [arXiv 2512.18231](https://arxiv.org/abs/2512.18231); [arXiv 2505.10604](https://arxiv.org/pdf/2505.10604)

### Inferences
- **Cross-model agreement (e.g. 3B vs 7B).** This is our most informative ensemble baseline, because the two sizes may have different position biases. It costs the extra model's latency per answer (the 7B is slower than the 3B) and the GPU memory to keep both loaded. Shared training data may correlate their biases.
- **Synchronous flip-TTA.** Query the original and the mirrored version of the same frame and require agreement. This is the "2-query" version of our test. It doubles latency per accepted vote (about 3.2-5.6 s) but removes the scene-change confound between consecutive frames. It is the fairest "same signal, explicit cost" comparison for the mirror test.

### Gaps
- I found no published numbers on error-detection AUROC from flip-TTA agreement for VLM grounding.

## 5. Asking twice with swapped / perturbed inputs (counterfactual / contrastive prompting) as a bias detector

### Takeaway
This is the closest prior art to the mirror test. The LLM-as-judge literature makes swapping the two candidates and requiring the same verdict ("position consistency") a standard position-bias check, and multiple-choice debiasing (PriDe) permutes the options to estimate a positional prior. For Qwen2.5-VL specifically, a Nov 2026 paper shows the left/right answer is carried mostly by the ViT's width position code. It also finds that Qwen2.5-VL-3B has a "left" fallback prior, which is direct evidence that the model class shows systematic position bias.

### Cited Findings
- **MT-Bench / LLM-as-judge (Zheng et al., NeurIPS 2023 Datasets & Benchmarks).** Defines consistency as the share of cases where the judge's verdict holds after the two answers swap positions. Most judges tested favoured the first position. — [arXiv 2306.05685](https://arxiv.org/abs/2306.05685)
- **Shi et al., "Judging the Judges: A Systematic Study of Position Bias in LLM-as-a-Judge", arXiv 2406.07791 (2024-25).**
  - Defines position consistency (same choice after a swap), preference fairness, and repetition stability.
  - A judge can be highly consistent yet still positionally biased, so consistency does not imply fairness.
  - Inconsistency concentrates on closely matched pairs.
  - [arXiv 2406.07791](https://arxiv.org/abs/2406.07791)
- **Swap-and-compare is the convention, at 2× cost.** It "conventionally requires evaluating the same pair in both orders". A 2026 paper instead predicts flips from residual-stream activations with a single pass. — [arXiv 2610.07115](https://arxiv.org/pdf/2610.07115)
- **Wang et al., "Large Language Models are not Fair Evaluators", ACL 2024 (from prior knowledge, not re-fetched this session).** Balanced Position Calibration averages scores over both orders. — [arXiv 2305.17926](https://arxiv.org/abs/2305.17926)
- **Zheng, Zhou, Meng, Zhou, Huang, "Large Language Models Are Not Robust Multiple Choice Selectors", ICLR 2024.**
  - LLMs are sensitive to option-position changes. They attribute this mostly to token bias toward option IDs like A/B/C/D.
  - PriDe estimates a prior over option IDs by permuting option contents on a small set of samples, then reuses it. This is cheaper than permuting every query.
  - [arXiv 2309.03882](https://arxiv.org/abs/2309.03882); [ICLR 2024](https://iclr.cc/virtual/2024/poster/17638)
- **Cui, Yang, Lin, Feng, Chen, "Where Do Vision-Language Models Get Left and Right? Position-Code Counterfactuals in Qwen2.5-VL, Qwen3-VL and InternVL3", arXiv 2611.14060 (Nov 2026).**
  - Mirroring only the ViT width position ids, with pixels fixed, reproduces the flipped-image answer on 84.3-93.2% of CV-Bench left-right questions.
  - For Qwen2.5-VL-3B the figure is 87.5%, "partly a *left* fallback".
  - LLM-side position-id and token-order mirrors change at most 2.8% of answers.
  - In Qwen2.5-VL-7B, the effect sits in the four global-attention ViT blocks, chiefly the last.
  - Random permutations flip 18.9-31.0 points more answers when they reverse the objects' order. This suggests that on CV-Bench "the answer thus tends to follow the objects' order in the ViT code."
  - The related-work section notes that when high-resolution inputs degrade the visual position encodings, shuffling them shifts coordinate predictions consistently toward the model's spatial priors.
  - [arXiv 2611.14060](https://arxiv.org/abs/2611.14060)
- **Spatial attention bias (arXiv 2512.18231).** Open VLMs show a consistent left-to-right preference, measured with image-and-horizontal-flip pairs. — [arXiv 2512.18231](https://arxiv.org/abs/2512.18231)

### Inferences
- **The mirror test is a swap-consistency check.** It is the visual analogue of judge position-consistency, with mirroring standing in for swapping the candidates. Our variant amortises the second query across consecutive frames instead of re-querying.
- **The prior-art caution applies to us.** Consistency does not equal correctness. A model can be consistently right-biased after mirroring only if its bias is tied to content rather than position. Mirror-consistency then filters position-tied bias, but not content-tied confusion between the two near-identical balls.
- **A PriDe-style alternative.** Estimate Qwen's left/right prior once on calibration frames, then debias the logits (needs the logprobs from section 1). That avoids per-answer cost.

### Gaps
- I found no work that applies swap-consistency to grounding (box) outputs on near-identical object pairs, or that reports an AUROC for flip-disagreement as an error detector. The 2611.14060 paper is mechanistic, not a reliability gate.

## 6. Conformal prediction as a reliability wrapper

### Takeaway
Conformal prediction turns any score (logprob, vote share, mirror agreement) into prediction sets or abstention with a coverage guarantee, given a labelled calibration set and exchangeable data. It is a wrapper on top of a score, not a competing signal. Our temporally correlated robot frames break the exchangeability assumption.

### Cited Findings
- **Kostumov et al. 2024.** Applied conformal prediction to multiple-choice VQA across 20+ VLMs and 5 datasets. Uncertainty was not aligned with accuracy. — [arXiv 2402.14418](https://arxiv.org/abs/2402.14418)
- **Azad et al., "The Art of Saying 'Maybe'", arXiv 2509.13379 (2025).** A conformal uncertainty benchmark over 18 VLMs and 6 datasets. Uncertainty quality was worse on math and reasoning tasks. — [arXiv 2509.13379](https://arxiv.org/abs/2509.13379)
- **Conformal for MLLM grounding: "Seeing and Reasoning with Confidence", arXiv 2503.08308 (2025).** Expands predicted boxes using calibrated quantiles, giving coverage guarantees on box extent. — [arXiv 2503.08308](https://arxiv.org/pdf/2503.08308)
- **Background (from prior knowledge, not re-fetched this session):**
  - Angelopoulos & Bates, "A Gentle Introduction to Conformal Prediction", 2021. — [arXiv 2107.07511](https://arxiv.org/abs/2107.07511)
  - Kumar et al. 2023, conformal prediction for LLM multiple-choice QA using softmax over option letters. — [arXiv 2305.18404](https://arxiv.org/abs/2305.18404)
  - Quach et al., "Conformal Language Modeling", ICLR 2024. — [arXiv 2306.10193](https://arxiv.org/abs/2306.10193)

### Inferences
- **How it would fit us.** Run conformal on the binary "target ball A vs B" score. The set {A}, {B} or {A,B} gives a principled abstain rule ({A,B} = no vote).
- **No added inference cost.** The cost is a labelled calibration set, which we have in the twin recordings.
- **Guarantees are marginal.** They give no protection against a bias that is under-represented in the calibration data.

### Gaps
- I found no conformal work for instance disambiguation between two identical objects, or for sequential/correlated robot frames.

## 7. Practical: cheapest to implement on an HF transformers server, and latency per answer

### Takeaway
Ranked by added cost for us:

| Rank | Method | Added cost |
|---|---|---|
| 1 | Coordinate-token logprobs / first-digit margin | About 0 s, a one-line `generate` change |
| 2 | Mirror test as deployed | 0 extra queries, costs one frame of delay |
| 3 | Synchronous flip-pair (2 queries) | +1 query |
| 4 | Verbalized confidence | +1 short query |
| 5 | K-sample self-consistency / box voting | About K-1 extra generations, partly parallel |
| 6 | Cross-model (3B+7B) agreement | +1 query on a bigger model, plus memory |
| 7 | Attention-based (MTLA) | +1 eager-attention pass, possibly N rollouts |

Conformal wrapping adds no inference cost.

### Cited Findings
- **Logprobs in HF.** `output_scores=True, return_dict_in_generate=True` plus `compute_transition_scores(..., normalize_logits=True)`. Works under greedy decoding; beam search additionally needs `beam_indices`. — [HF forum](https://discuss.huggingface.co/t/announcement-generation-get-probabilities-for-generated-output/30075); [HF docs](https://huggingface.co/docs/transformers/v4.44.2/en/internal/generation_utils)
- **Internal token probability needs no extra forward pass**; it is computed from the per-step output distributions. — [arXiv 2607.22034](https://arxiv.org/html/2607.22034)
- **Attention-based confidence needs a separate eager-attention pass** because fused kernels such as FlashAttention do not expose attention weights. Its headline setting uses N=16 rollouts. — [arXiv 2607.05978](https://arxiv.org/abs/2607.05978)
- **Sampling-based grounding confidence (GUI-RC) requires multiple temperature samples per prediction.** — [arXiv 2508.05615](https://arxiv.org/abs/2508.05615)
- **Swap-based position checks conventionally cost 2× evaluation.** — [arXiv 2610.07115](https://arxiv.org/pdf/2610.07115)

### Inferences
Latency estimates, assuming a 1.6-2.8 s answer. These are not measured; they should be confirmed on the GPU box.

| Method | What it needs | Added latency per answer |
|---|---|---|
| Logprob / first-digit margin | logits (we have them) | about 0 s. `out.scores` is vocab-size logits per step (Qwen vocab about 151k), roughly tens of MB per answer on GPU. Slice the needed steps immediately. |
| Mirror test (ours) | 0 extra queries | 0 s. One-frame delay before a vote counts; half the frames are mirrored. |
| Flip-pair, same frame | 2 queries | +1.6-2.8 s, or about +40-80% if batched as a 2-image batch |
| Verbalized confidence | 1 extra short query | about +0.5-2 s (short output, full prefill) |
| Self-consistency, K=5 | K samples at T>0 | sequential +6-11 s; batched `num_return_sequences` roughly +1.5-3× |
| 3B+7B agreement | 2 models in memory | + the 7B latency (above the 3B's) |
| Conformal wrapper | labelled calibration set | 0 s at inference |

- **A fair comparison set.** Use the same recordings and gate each identity vote with:
  - (i) the logprob margin threshold,
  - (ii) the mirror test,
  - (iii) logprob AND mirror,
  - (iv) the synchronous flip-pair,
  - (v) K=5 sample vote share.

  Report error-detection AUROC and the accepted-vote error rate at matched coverage, plus seconds per accepted vote. Include a condition with an injected or known position bias (e.g. the 3B's reported left fallback, per 2611.14060). Sections 1 and 3 predict that this bias is invisible to (i) and (v) and visible to (ii) and (iv).

### Gaps
- I found no published latency figures for Qwen2.5-VL `output_scores` overhead or batched `num_return_sequences` on comparable hardware. These must be measured on the box.
- I could not verify whether newer transformers versions share the image-token prefill across `num_return_sequences` (as opposed to duplicating it).
