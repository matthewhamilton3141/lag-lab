# Spatial / position bias in VLMs when choosing among similar-looking objects

Context being checked against the literature: Qwen2.5-VL-3B, asked to localize "the black ball" with two black balls in view (one with a thin white ring), picked the right-hand ball 60/80 (75%); Qwen2.5-VL-7B 60%. A descriptive query ("the all-black ball, not the one with a white rim") gave 3B 63/80 correct and 7B 66/80. At low resolution (ring about 2 px), both models were near chance. Research date: 2026-11-25.

Verification note: items marked [abs/snippet only] were checked only against an arXiv abstract page or a search snippet, not the full paper. Items marked [full text] were read in the paper body (HTML or extracted PDF text).

## 1. Is left/right or positional bias in VLM answers and grounding documented?

### Takeaway
Yes. Since 2025 several papers measure it directly, and Qwen2.5-VL is among the models studied. The closest match to our setup is Cui et al. (Nov 2026). On two-option left/right questions, Qwen2.5-VL-3B shows a strong label prior: it answers "left" on 71.0% of CV-Bench left–right questions, while the gold rate is 47.8%. The paper traces left/right direction to the ViT width position code. Our bias runs the other way (toward the right-hand object, in a box/point output rather than a word answer), so the literature backs "small Qwen2.5-VL models carry a strong side prior that wins out when visual evidence is weak", not the direction we saw. I found no paper reporting a rightward bias in Qwen2.5-VL grounding between two near-identical objects.

### Cited Findings
**Qwen2.5-VL left/right mechanism and prior (most relevant)**
- Cui, Yang, Lin, Feng, Chen (2026), "Where Do Vision-Language Models Get Left and Right? Position-Code Counterfactuals in Qwen2.5-VL, Qwen3-VL and InternVL3", arXiv:2611.14060 (10 Nov 2026, preprint). [full text] — [arXiv](https://arxiv.org/abs/2611.14060)
  - Mirroring only the ViT width position ids, with pixels unchanged, reproduces the answer the model gives on a horizontally flipped image on 84.3–93.2% of CV-Bench left–right questions (Qwen2.5-VL-7B 93.2%, InternVL3-2B 84.3%, Qwen3-VL-4B 89.6%, InternVL3-8B 93.2%). Qwen2.5-VL-3B reaches 87.5%, "partly a left fallback". — [arXiv](https://arxiv.org/abs/2611.14060)
  - Baseline agreement between the original answer and the flipped-image answer: 46.0% for Qwen2.5-VL-3B against 8.6% for Qwen2.5-VL-7B, 19.8% for InternVL3-2B and 6.3% for Qwen3-VL-4B. The 3B figure is high "mostly because both are left". — [arXiv](https://arxiv.org/abs/2611.14060)
  - "Qwen2.5-VL-3B already answers left on 71.0% of left–right questions, against 47.8% in the gold labels." In this model all original "right" answers flip under the mirror, but only 62.2% of the "left" answers do. — [arXiv](https://arxiv.org/abs/2611.14060)
  - Original left–right accuracy on CV-Bench Relation: Qwen2.5-VL-3B 73.1%, Qwen2.5-VL-7B 90.1%, InternVL3-2B 72.1%, Qwen3-VL-4B 93.2%. — [arXiv](https://arxiv.org/abs/2611.14060)
  - With the ViT width code removed or averaged, left–right accuracy falls to 48.0–50.1%. In Qwen2.5-VL-3B, 99.2% of answers then collapse to "left". — [arXiv](https://arxiv.org/abs/2611.14060)
  - Mirroring LLM-side width ids changes at most 2.5% of geometry-consistent left–right answers. Token-order-only mirrors change 2.3–2.9%. So direction comes from the ViT position code, not from LLM token order. In Qwen2.5-VL-7B the effect sits in the global-attention ViT blocks, mostly the last one. — [arXiv](https://arxiv.org/abs/2611.14060)
  - Caveat the authors flag: in CV-Bench, "left" and "above" are always option A, so the label prior is confounded with option order. With swapped options, one rate goes from 58.9% to a mean of both orders of 52.2% (Appendix C). — [arXiv](https://arxiv.org/abs/2611.14060)
  - "Most remaining errors give the same relation whichever object is asked about": an object-independent prior-type error. — [arXiv](https://arxiv.org/abs/2611.14060)

**Same content, different position in the image**
- Zhu, Bai, Chen, Xiang, Pan, Hou, Guan, Yu, Zhang (2025, v2 Feb 2026), "Beyond the Vision Encoder: Identifying and Mitigating Spatial Bias in Large Vision-Language Models", arXiv:2509.21984 (preprint). [full text] — [arXiv](https://arxiv.org/html/2509.21984v2)
  - Setup: 10,000 LAION image–caption pairs. The key image is placed in each of the 9 cells of a 3×3 grid (840×840 px) with 8 distractors, giving 90,000 yes/no samples. — [arXiv](https://arxiv.org/html/2509.21984v2)
  - Average accuracy and across-position variance Δ: Qwen2.5-VL-7B 82.49 / 1.54; Qwen2.5-VL-72B 70.12 / 0.95; Qwen3-VL-8B 72.47 / 5.98; InternVL3-8B 83.98 / 2.82; Gemma3n-E4B 89.32 / 2.39; LLaVA-v1.6-7B 70.82 / 14.93, with a per-position range of 65.87–77.75. — [arXiv](https://arxiv.org/html/2509.21984v2)
  - The authors argue the bias is not RoPE decay (no correlation with token distance), not perception (models locate the key image wherever it is), and not the vision encoder (image–text similarity is stable). They put it in the LLM, citing a mismatch between bidirectional ViT attention and causal LLM attention. This is a hypothesis with indirect evidence. It partly conflicts with Cui et al. 2026, who locate left/right direction in the ViT position code. — [arXiv](https://arxiv.org/html/2509.21984v2); [Cui et al.](https://arxiv.org/abs/2611.14060)
  - Mitigation, Adaptive Global Context Injection (AGCI, LoRA on 10K samples): Qwen2.5-VL-7B goes from 82.49 to 89.56 (Δ 1.54 to 0.84); Qwen2.5-VL-72B from 70.12 to 86.11. The fetch flagged some table inconsistencies in the paper. — [arXiv](https://arxiv.org/html/2509.21984v2)

**Left-first ordering in descriptions**
- Chaudhary, Goyal, Narang, Kumar (Dec 2025), "Investigating Spatial Attention Bias in Vision-Language Models", arXiv:2512.18231 (preprint). [full text] — [arXiv](https://arxiv.org/html/2512.18231v1)
  - Setup: two Caltech-101 images concatenated side by side, each pair also shown flipped, 50 pairs in all. With a neutral "Describe the image" prompt, Qwen2.5-VL-7B described the left image first 97% of the time. The Arabic (RTL) fine-tuned AIN model also scored 97%, which argues against reading direction as the cause. — [arXiv](https://arxiv.org/html/2512.18231v1)
  - With a directional prompt, the share of pairs showing left bias was: InternVL2-8B 80%, InternVL3-8B 77%, Qwen2.5-VL-7B 48% (33% right bias), Qwen2-VL-7B 39%, GPT-5 Nano 14%. On dense desktop UIs, several closed models turned right-biased; GPT-5 Nano showed 67% right bias. The sample is small, and character length is a crude proxy for attention. — [arXiv](https://arxiv.org/html/2512.18231v1)

**Directional and lexical priors, multi-image order** [abs/snippet only]
- "Mechanistic Diagnostics of Spatial Lexical Bias in Multimodal LLM Spatial Reasoning", arXiv:2606.01914 (2026). Per the search snippet, an added fifth option in a direction question is most often "behind", and LLaVA-family models favor the first answer slot. — [arXiv](https://arxiv.org/html/2606.01914)
- "Evaluating Stochastic Collapse and Implicit Bias in MLLMs", arXiv:2606.05874 (2026). Per the search snippet, when asked to pick an arrow direction at random, models prefer right- and up-pointing arrows across layouts. This is a rightward default seen in a different task. — [arXiv](https://arxiv.org/pdf/2606.05874)
- Tian, Zou, Yang, Zhang (2025), "Identifying and Mitigating Position Bias of Multi-image Vision-Language Models", CVPR 2025, arXiv:2503.13792.
  - With the Position-wise QA (PQA) task, open-source LVLMs reason best on later images and worse on early or middle ones; proprietary models do better at the start and end and worst in the middle. — [arXiv](https://arxiv.org/abs/2503.13792)
  - Mitigation, SoFA: a training-free interpolation between causal and bidirectional inter-image attention. — [arXiv](https://arxiv.org/abs/2503.13792)
- "Logit-Attention Divergence: Mitigating Position Bias in Multi-Image Retrieval", arXiv:2605.11591 (2026). Predictions follow input order rather than relevance. — [arXiv](https://arxiv.org/html/2605.11591v1)
- "Positional Bias in Multimodal Embedding Models", arXiv:2511.11216 (2025). Positional bias appears in both the text and image encoders of CLIP-style models. — [arXiv](https://arxiv.org/html/2511.11216)
- "Left–Right Symmetry Breaking in CLIP-style VLMs Trained on Synthetic Spatial-Relation Data", arXiv:2601.12809 (2026). Left/right discrimination arises from interactions between positional and token embeddings, which produce a horizontal attention gradient. — [arXiv](https://arxiv.org/html/2601.12809)

**Classic benchmarks (spatial relations and basic visual failures)**
- Kamath, Hessel, Chang (2023), "What's 'up' with vision-language models? Investigating their struggle with spatial reasoning", EMNLP 2023, arXiv:2310.19785.
  - 18 VLMs "all perform poorly". The best, BLIP fine-tuned on VQAv2, reaches 56% against 99% for humans. — [arXiv](https://arxiv.org/abs/2310.19785)
  - Cause: LAION-2B has little reliable data on spatial prepositions, and up-weighting preposition data or fine-tuning does not fix it. — [arXiv](https://arxiv.org/abs/2310.19785)
- Tong, Liu, Zhai, Ma, LeCun, Xie (2024), "Eyes Wide Shut? Exploring the Visual Shortcomings of Multimodal LLMs", arXiv:2401.06209 (CVPR 2024 per my knowledge; the arXiv page lists no venue). [full text]
  - MMVP is built from "CLIP-blind pairs": images CLIP embeds as similar despite clear visual differences. The best analogue to our near-duplicate balls. — [arXiv](https://arxiv.org/html/2401.06209v2)
  - Humans average 95.7%. "Models except GPT-4V and Gemini scored below random guess level (25%)." LLaVA-1.5 scores 24.7. — [arXiv](https://arxiv.org/html/2401.06209v2)
  - The nine failure patterns include "Presence of Specific Features", "Color and Appearance" and "Positional and Relational Context". — [arXiv](https://arxiv.org/html/2401.06209v2)
  - Mixture-of-Features (adding DINOv2 features) lifts LLaVA-1.5 from 24.7 to 28.0, and to 31.3 with 1152 tokens. — [arXiv](https://arxiv.org/html/2401.06209v2)
- Rahmanzadehgervi, Bolton, Taesiri, Nguyen (2024), "Vision language models are blind", arXiv:2407.06581 (ACCV 2024 per my knowledge; not confirmed on the abs page).
  - BlindTest has 7 low-level tasks: overlapping circles, line intersections, circled letter, counting, and others. — [arXiv](https://arxiv.org/abs/2407.06581)
  - Four SOTA VLMs average 58.07%; the best, Claude 3.5 Sonnet, reaches 77.84%; expected human accuracy is 100%. — [arXiv](https://arxiv.org/abs/2407.06581)

### Inferences
- Our 3B result (75% right-hand picks) has a strong published analogue: Qwen2.5-VL-3B answering "left" on 71.0% of left/right items against a 47.8% gold rate. The side is different and the output format is different (coordinates versus a word), so this is an analogue, not a replication.
- In both cases the smaller model's side prior is larger. The 3B mirror-flip baseline is 46.0% against 8.6% for the 7B, which fits our 3B 75% against 7B 60%.
- The direction of a default may depend on the task and output format. The 2026 arrow study finds a rightward default; Cui et al. find a leftward word prior partly tied to option A. So the right-hand preference in a grounding task is plausible, but it is not documented for Qwen.
- If the left/right code sits in the ViT width position ids (Cui et al.), then a horizontally mirrored image is a clean test. A model reading the attribute should follow the target across the mirror; a model with a side prior should keep its side. That is our mirror test. Cui et al. used exactly this real horizontal-flip counterfactual on Qwen2.5-VL-3B/7B.

### Gaps
- No paper found that reports a left vs right pick rate in box or point grounding between two same-category, near-identical objects for Qwen2.5-VL. The rightward direction we saw is undocumented.
- Exact per-model MMVP numbers for GPT-4V and Gemini were not extractable (they appear only in a chart).
- The venue labels for MMVP, V* and VLMs-are-blind come from memory, not from the fetched pages.

## 2. Referring expression comprehension with same-category / near-duplicate distractors; attributes vs location shortcuts

### Takeaway
Classic RefCOCO-style benchmarks overstate grounding ability. On adversarial same-category distractors, Qwen2.5-VL-72B drops from 92.7% to 58.3%, and models "often select the hard distractor". Models do use disambiguating language when it exists: redirecting the expression moves 90–94% of predictions. This matches our finding that a descriptive, contrastive query sharply reduces the bias.

### Cited Findings
- Dong, Yang, Ju, Zhao, Zhang, Wang, Zeng, Lu, Fu (2026), "Ref-Adv: Exploring MLLM Visual Reasoning in Referring Expression Tasks", arXiv:2602.23898 (preprint). [full text]
  - Construction: images with at least 3 same-category instances; GPT-4o finds the most similar pair. Hard distractors "partially match, but do not exactly satisfy" the expression, sometimes expressed through negation of the distractor's descriptors, as in our "not the one with a white rim". — [arXiv](https://arxiv.org/html/2602.23898)
  - Qwen2.5-VL-72B Acc@0.5: RefCOCO 92.7, RefCOCO+ 88.9, RefCOCOg 89.9, Ref-Adv 58.3. — [arXiv](https://arxiv.org/html/2602.23898)
  - A content-free "the one" prompt still scores 35.1% on RefCOCO against 21.4% on Ref-Adv, showing dataset priors and shortcuts on RefCOCO. — [arXiv](https://arxiv.org/html/2602.23898)
  - Bag-of-words scrambling costs 16.8 points on Ref-Adv against 9.9–14.6 on RefCOCO variants. — [arXiv](https://arxiv.org/html/2602.23898)
  - "Models often select the hard distractor as the answer"; there is no quantitative breakdown by side. — [arXiv](https://arxiv.org/html/2602.23898)
- Li, Zhou, Wang, Deng, Wang, Wei, Zhao, Zhou (2026), "InstanceBench: Diagnosing Referential Reasoning and Target Identity in Referring Expression Segmentation", arXiv:2610.09478 (preprint). [full text, partial]
  - Target-identity errors, meaning the wrong instance, account for 73.45–80.79% of failures below IoU 0.7; confirmed same-class switches make up 52.67–58.40%. — [arXiv](https://arxiv.org/html/2610.09478v1)
  - Replacing the expression with the bare category name costs 36.95–44.91 mIoU, the analogue of our bare "the black ball". Redirecting the expression to another same-category instance moves 90.29–94.23% of predictions to it. — [arXiv](https://arxiv.org/html/2610.09478v1)
  - Directional extremal expressions are "comparatively easy"; ordinal expressions are 10–17 mIoU harder. — [arXiv](https://arxiv.org/html/2610.09478v1)
  - Caution: the fetched page names models ("Qwen3.8-27B", "Gemini-3.8-Flash") I could not cross-check. — [arXiv](https://arxiv.org/html/2610.09478v1)
- Location words are a known dataset shortcut. MAttNet (Yu et al., CVPR 2018) reports about 41% of RefCOCO and 36% of RefCOCOg expressions containing absolute location words. RefCOCO+ banned location words to force appearance-based reference. [snippet only] — [MAttNet arXiv:1801.08186](https://arxiv.org/pdf/1801.08186); [REC survey arXiv:2007.09554](https://arxiv.org/pdf/2007.09554)
- Chen et al. (CVPR 2020), "Cops-Ref". Adds distracting images containing same-category objects with similar attributes, and flags dataset bias as a major issue in REC. [snippet only] — [CVPR 2020](https://openaccess.thecvf.com/content_CVPR_2020/papers/Chen_Cops-Ref_A_New_Dataset_and_Task_on_Compositional_Referring_Expression_CVPR_2020_paper.pdf)
- Deng, Cao, Chen, Hooi (2025), "Words or Vision: Do Vision-Language Models Have Blind Faith in Text?", CVPR 2025, arXiv:2503.02199. [abs only]
  - Across 10 VLMs and four vision-centric tasks, models over-trust text that conflicts with the image. Token order can amplify this through positional biases inherited from the LLM. — [arXiv](https://arxiv.org/abs/2503.02199)
  - Mitigation: SFT with text augmentation. — [arXiv](https://arxiv.org/abs/2503.02199)

### Inferences
- Our underspecified query "the black ball" matches both balls, since the ringed ball is also black. That makes it the Ref-Adv / InstanceBench "category-name-only" condition: the model has to break a tie, and a positional default breaks it.
- The descriptive query moving 3B to 63/80 and 7B to 66/80 parallels InstanceBench's 90–94% redirect rate. Models do follow distinguishing language when the visual attribute is resolvable.
- The Ref-Adv "the one" result (35.1% on RefCOCO) shows that REC accuracy on standard benchmarks includes prior-driven hits. A side-balanced mirror test removes that inflation.

### Gaps
- No paper found that quantifies a left/right side preference specifically among same-category distractors in MLLM grounding. Ref-Adv gives qualitative "picks the hard distractor" only.
- I did not locate a paper titled "Referring expression shortcuts" as such; the closest are Ref-Adv and Cops-Ref.

## 3. Evidence specific to Qwen2-VL / Qwen2.5-VL grounding behaviour or biases

### Takeaway
Qwen2.5-VL is now a standard subject in bias papers. It shows a side prior at 3B, position-dependent accuracy at 7B and 72B, and a 97% left-first description order at 7B. Grounding-specific failure reports exist but are mostly qualitative or anecdotal. The Qwen2.5-VL technical report does not analyse failure modes.

### Cited Findings
- Qwen2.5-VL-3B shows a "left" prior (71.0% against 47.8% gold) and has much weaker flip-following than the 7B (baseline original-vs-flip agreement 46.0% against 8.6%). — [Cui et al. 2026](https://arxiv.org/abs/2611.14060)
- Qwen2.5-VL-7B and 72B have accuracy that depends on where in a 3×3 grid the key content sits (Δ 1.54 and 0.95). Qwen3-VL-8B is more position-biased (Δ 5.98) than Qwen2.5-VL despite a similar architecture. — [Zhu et al. 2025](https://arxiv.org/html/2509.21984v2)
- Qwen2.5-VL-7B describes the left image first 97% of the time, and shows "directional refusal": it starts with the left image even when told to go right to left. — [Chaudhary et al. 2025](https://arxiv.org/html/2512.18231v1)
- HumaniBench (arXiv:2505.11454) found that in Qwen2.5-VL failed grounding cases, attention on the ground-truth region is still above random: mean attention ratio 1.144, with 90.9% of failed examples above 1. This suggests errors in box generation rather than in attention. [snippet only] — [arXiv](https://arxiv.org/pdf/2505.11454)
- In a remote-sensing multi-entity grounding benchmark, Qwen2.5-VL-7B "is misled by similar and repetitive structures and selects incorrect yet plausible regions". [snippet only] — [arXiv:2603.12788](https://arxiv.org/pdf/2603.12788)
- In "Visual Position Prompt for MLLM based Visual Grounding", Qwen2.5-VL-7B sometimes fails to recognize the correct referent and localizes an unrelated object. [snippet only] — [arXiv:2503.15426](https://arxiv.org/html/2503.15426v4)
- Anecdotal user report (GitHub issue #721, QwenLM/Qwen3-VL repo): after fine-tuning, Qwen2.5-VL-7B shifts boxes upward, more so for lower targets, and the reporter says Qwen2-VL behaved the same. This is not a formal study. [snippet only] — [GitHub](https://github.com/QwenLM/Qwen3-VL/issues/721)
- The Qwen2.5-VL Technical Report (Bai et al., 2025, arXiv:2502.13923) describes grounding capability but, per the search summary, contains no failure or bias analysis. — [arXiv](https://arxiv.org/pdf/2502.13923)

### Inferences
- The 3B-versus-7B gap we see (75% against 60% one-sided) matches the published pattern: the smaller Qwen2.5-VL leans much more on a prior. Cui et al. report that the 3B falls back to its prior while the 7B follows geometry.
- HumaniBench's "attention is on target but the box is wrong" result suggests some grounding errors come from decoding rather than from perception. A pointing or box output may carry its own spatial default, separate from the word-answer prior.

### Gaps
- No Qwen paper reports grounding pick-rates among identical-category objects split by side.
- I found no study of whether Qwen2.5-VL's absolute-pixel coordinate output creates a right or larger-x bias.

## 4. Resolution effects: losing small attribute details

### Takeaway
It is well documented that fine attributes of small objects are lost at standard input resolutions, and that targeted zoom or crop recovers them. A ring about 2 px wide is well below the scale at which these benchmarks already show failures. Near-chance performance at low resolution is therefore expected: the attribute is invisible, so only the side prior remains.

### Cited Findings
- Wu & Xie (2023), "V*: Guided Visual Search as a Core Mechanism in Multimodal LLMs" (SEAL), arXiv:2312.14135 (CVPR 2024 per my knowledge; not stated on the page). [full text]
  - V*Bench: 191 SA-1B images, average resolution 2246×1582, split into attribute recognition (115) and spatial relationship (76). — [arXiv](https://arxiv.org/html/2312.14135)
  - Accuracy as attribute / spatial / overall: GPT-4V 51.30 / 60.52 / 54.97; Gemini Pro 40.86 / 59.21 / 48.16; LLaVA-1.5 43.47 / 56.57 / 48.68; SEAL (guided search plus zoom) 74.78 / 76.31 / 75.39. — [arXiv](https://arxiv.org/html/2312.14135)
- Wang, Ding, Zeng, Zhou, Shen, Luo, Tao (2024), "Divide, Conquer and Combine" / HR-Bench, arXiv:2408.15556 (AAAI 2025 per my knowledge; not stated on the page).
  - On 4K and 8K images, the best MLLM reaches 63% against 87% for humans; "downsampling HR images leads to vision information loss". — [arXiv](https://arxiv.org/abs/2408.15556)
  - DC², which works patch-wise, gives +6% relative. — [arXiv](https://arxiv.org/abs/2408.15556)
- MMVP's "Presence of Specific Features" and "Color and Appearance" patterns, built on CLIP-blind pairs, show that CLIP-style encoders can embed visually distinct images as near-identical. — [Tong et al. 2024](https://arxiv.org/html/2401.06209v2)
- "Vision language models are blind": failures on simple fine geometric detail, such as which letter is circled or whether circles overlap. — [arXiv](https://arxiv.org/abs/2407.06581)
- The project's own crop-upscaling (commit 7a366cd, "send the crop upscaled 2x") matches the zoom remedy in V*/SEAL and DC² — [V*](https://arxiv.org/html/2312.14135); [HR-Bench](https://arxiv.org/abs/2408.15556)

### Inferences
- At low resolution the two balls are effectively an MMVP-style CLIP-blind pair. Bias then becomes the only signal. That explains why both models were near chance, with the side prior appearing as any deviation from 50%.
- Pezeshkpour & Hruschka (Section 5) and Zheng et al. (Section 5) find order bias is strongest when the options are close in quality. The visual analogue is that side bias appears when the attribute is near the resolution limit.

### Gaps
- I found no paper that measures attribute-recognition accuracy as a function of the feature's pixel width for Qwen2.5-VL (for example, at a 14 px patch with 2×2 merge, giving 28 px per LLM token).

## 5. Text-side analogue: option-order / position bias in LLM MCQ and LLM-as-judge

### Takeaway
Position bias in LLMs is well quantified, and the standard diagnostic and fix is to swap the order and check consistency. That is exactly what the visual mirror test does. The bias is largest when the candidates are close, matching our near-duplicate balls.

### Cited Findings
- Zheng, Chiang, Sheng, et al. (2023), "Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena", NeurIPS 2023 Datasets & Benchmarks, arXiv:2306.05685. [full text]
  - Consistency under swapping two answers, as consistent / biased-first / biased-second: GPT-4 65.0 / 30.0 / 5.0; GPT-3.5 46.2 / 50.0 / 1.2; Claude-v1 23.8 / 75.0 / 0.0 (Table 2, default prompt). — [arXiv](https://arxiv.org/abs/2306.05685)
  - Mitigation: "call a judge twice by swapping the order of two answers and only declare a win when an answer is preferred in both orders", otherwise call it a tie. Few-shot examples raise GPT-4 consistency from 65.0% to 77.5%. — [arXiv](https://arxiv.org/abs/2306.05685)
  - "The position bias is more noticeable for models with close performance and can almost disappear when the performance of the two models differs a lot". GPT-3.5 vs Claude-v1 is 67.5% consistent; GPT-3.5 vs LLaMA-13B is 98.8% (Table 11). — [arXiv](https://arxiv.org/abs/2306.05685)
- Pezeshkpour & Hruschka (2023), "Large Language Models Sensitivity to the Order of Options in Multiple-Choice Questions", arXiv:2308.11483 (published in NAACL 2024 Findings per my knowledge; the page lists no venue).
  - Reordering options produces a performance gap of "approximately 13% to 75%". — [arXiv](https://arxiv.org/abs/2308.11483)
  - Sensitivity arises when the model is uncertain between its top two or three choices. — [arXiv](https://arxiv.org/abs/2308.11483)
  - Calibration gives up to 8 points of improvement. — [arXiv](https://arxiv.org/abs/2308.11483)
- Zheng, Zhou, Meng, Zhou, Huang (2023/24), "Large Language Models Are Not Robust Multiple Choice Selectors", ICLR 2024 Spotlight, arXiv:2309.03882.
  - "Selection bias" toward specific option IDs, traced mainly to token bias (a prior on A/B/C/D), across 20 LLMs. — [arXiv](https://arxiv.org/abs/2309.03882)
  - PriDe estimates the prior by permuting option contents on a few samples, then debiases the remaining samples. — [arXiv](https://arxiv.org/abs/2309.03882)
- The multimodal bridge is Cui et al. 2026: CV-Bench keeps "left" as option A, so Qwen2.5-VL-3B's "left" prior is partly an option-order prior. They re-run with swapped options for this reason. — [arXiv](https://arxiv.org/abs/2611.14060)

### Inferences
- Mapping to our test: swapping answer order corresponds to mirroring the image; "consistency" is the share of trials where the model picks the same physical object in both the original and the mirror; "biased toward first" is "biased toward right". On this reading, Qwen2.5-VL-3B with the bare query behaves like Claude-v1 as a judge with the default prompt: strongly one-sided.
- The swap-and-require-agreement rule transfers directly: accept an identity only if the model picks the same object in both the original and the mirrored frame.
- PriDe-style prior estimation also transfers: estimate the side prior from a few mirrored pairs, then subtract it.

### Gaps
- Wang et al. (2023, "Large Language Models are not Fair Evaluators", arXiv:2305.17926) also documents judge order bias. I did not verify its numbers in this session.

## 6. Known mitigations

### Takeaway
Mitigations fall into four families:
1. Contrastive, attribute-rich prompts.
2. Swap or flip consistency checks and averaging.
3. Prior calibration.
4. Architectural or attention fixes, plus zoom for resolution.

For a training-free deployment, the first three apply directly. Our descriptive query already reproduces the first.

### Cited Findings
- **Distinguishing attributes and negation in the expression.** Ref-Adv expressions contrast the target with the hard distractor, including negation. InstanceBench shows 90–94% of predictions follow the described instance. — [Ref-Adv](https://arxiv.org/html/2602.23898); [InstanceBench](https://arxiv.org/html/2610.09478v1)
- **Swap or flip consistency.**
  - Judges: the swap-order, win-only-if-both rule. — [Zheng et al. 2023](https://arxiv.org/abs/2306.05685)
  - Vision: real horizontal flips as counterfactuals, and flip-agreement as a metric. — [Cui et al. 2026](https://arxiv.org/abs/2611.14060); [Chaudhary et al. 2025](https://arxiv.org/html/2512.18231v1)
- **Calibration and prior removal.** PriDe permutation-based prior estimation. — [Zheng et al. ICLR 2024](https://arxiv.org/abs/2309.03882)
- **Calibration.** Up to +8 points in MCQ. — [Pezeshkpour & Hruschka 2023](https://arxiv.org/abs/2308.11483)
- **Architectural or attention fixes.**
  - AGCI global-context injection reduces position variance; for Qwen2.5-VL-72B Δ goes from 0.95 to 0.12. — [Zhu et al. 2025](https://arxiv.org/html/2509.21984v2)
  - SoFA attention interpolation for multi-image order. — [Tian et al. CVPR 2025](https://arxiv.org/abs/2503.13792)
  - Mixture-of-Features (DINOv2) for CLIP-blind patterns. — [Tong et al. 2024](https://arxiv.org/html/2401.06209v2)
- **Structured output prompts.** A JSON-structured prompt reduced InternVL2-8B strong left bias from 80% to 47%. — [Chaudhary et al. 2025](https://arxiv.org/html/2512.18231v1)
- **Resolution.** Guided search and zoom (SEAL) raises V* attribute accuracy from about 51% (GPT-4V) to 74.78%. — [V*](https://arxiv.org/html/2312.14135)
- **Resolution.** Patch-wise processing (DC²). — [HR-Bench](https://arxiv.org/abs/2408.15556)
- **Limits of instruction-only fixes.** In "Vision Language Models are Biased" (arXiv:2505.23941), instructing models to rely only on the image improved counting by at most about 2 points. Telling a model to be unbiased is weak compared with giving it discriminating content. [snippet only] — [arXiv](https://arxiv.org/pdf/2505.23941)

### Inferences
- Recommended protocol, consistent with the literature:
  1. Use a contrastive attribute query.
  2. Run each frame plus its horizontal mirror, and accept an identity only when the answers are mirror-consistent; otherwise report "uncertain".
  3. Optionally estimate the per-model side prior on mirrored pairs and correct for it.
  4. Gate on resolution: upscale or crop so the distinguishing feature spans several ViT patches.
- The residual 3B error under the descriptive query (17/80 wrong) may still carry the side prior. Splitting those errors by side would show whether the descriptive query removes the bias or only dilutes it.

### Gaps
- No published study found that combines flip-averaging with grounding outputs (boxes or points) for MLLMs specifically. Flip-consistency is used as a diagnostic in Cui et al., not as a deployed decision rule.
- No calibration method found that is designed for coordinate outputs rather than option tokens.
