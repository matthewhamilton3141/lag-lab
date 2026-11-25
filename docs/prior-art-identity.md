# Lag Lab's mirror test in the real world: what it's called and who does it

Companion to [prior-art.md](prior-art.md), which covers the latency side. Researched 2026-11-25.

## The short answer

Most of the pieces are known and have names. One combination looks new. Swapping where two candidates sit and checking whether the model's choice follows the content is a standard test. LLM-judge papers call it **position consistency**, or its inverse, the **conflict rate** ([Zheng et al. 2023](https://arxiv.org/abs/2306.05685), [Wang et al. 2024](https://arxiv.org/pdf/2305.17926)). Vision papers call the same move **flip test-time augmentation (TTA)** or **equivariance consistency**, and software testing calls it a **metamorphic relation** ([Bahat & Shakhnarovich](https://arxiv.org/abs/2006.16705), [Kundu et al.](https://openaccess.thecvf.com/content/CVPR2022/papers/Kundu_Uncertainty-Aware_Adaptation_for_Self-Supervised_3D_Human_Pose_Estimation_CVPR_2022_paper.pdf), [DeepTest](https://arxiv.org/abs/1708.08559)).

Position bias in VLMs is documented, and in our exact model. A November 2026 preprint finds that Qwen2.5-VL-3B answers "left" on 71.0% of left/right questions where the right answer is "left" 47.8% of the time. The same paper traces left/right to the vision encoder's position code, and it already uses real mirrored images as a probe ([Cui et al.](https://arxiv.org/abs/2611.14060)). Our bias points the other way (right), and we found no paper on side bias between two near-identical objects when the model answers with a box.

Tracking has a named slot for each part of our identity layer: identity belief matrix, classification-aided association, out-of-sequence retrodiction, and reliability discounting. All of these methods take the identity sensor's error rates as known in advance, and none estimates them online. The theory also explains our known limit. Without labels, you can only estimate a sensor's error rates if you have at least three independent sources and you assume each is better than chance ([Platanios et al.](https://www.auai.org/uai2014/proceedings/individuals/313.pdf)). So a VLM that is decisive, consistent and wrong cannot be caught.

What we did not find anywhere: alternating the mirror across frames you were sending anyway, so that consecutive answers become free tests, and using the running score to gate a slow sensor's identity votes inside a tracker. That combination looks new. It is still an engineering combination of known parts, and our own evidence for it is thin.

## Lag Lab pieces and their real names

| Lag Lab piece | What the field calls it | Who uses it | How ours compares |
|---|---|---|---|
| Late VLM answer votes for the track nearest at capture time; decaying per-track score | Identity evidence ("local information") in **identity management**; **classification-aided data association**; OOSM "retrodict, then associate" | Hwang/Balakrishnan/Tomlin MTIM (2007); Schumitsch/Thrun IMKF (2006); Bar-Shalom/Kirubarajan/Gokberk (2005); MathWorks `trackerJPDA` class fusion | Our score is the IMKF's additive log-evidence cut down to one "is-target" row, and decay plays the role of the mixing step. They weight evidence by a **known confusion matrix**. Our fixed vote weight quietly assumes a fixed, symmetric one. |
| Mirror every other frame, un-mirror the answer | **Flip TTA**; **equivariance consistency**; **metamorphic relation**; real-flip counterfactual | Bahat & Shakhnarovich (2020); CALD (2022); Kundu et al. CVPR 2022; DeepTest ICSE 2018; Cui et al. 2026 on Qwen2.5-VL | TTA flips the *same* image and pays a second forward pass. Ours flips alternate *production* frames at zero extra queries, but mixes model inconsistency with real scene change between frames. |
| Two consecutive answers from opposite views = one test | **Position consistency / conflict rate** (swap the candidates, see if the verdict follows); **forward-backward error** (online self-check by a known transform) | MT-Bench judges; Wang et al. ACL 2024; Shi et al. "Judging the Judges"; Kalal et al. ICPR 2010 | Same structure as a judge swap test, in image space. Our 3B with "the black ball" was consistent on 18/40 scenes (45%). For scale, GPT-4 as judge was 65% consistent on MT-Bench. Different task, so this is an analogy, not a ranking. |
| Running mirror score (agree+1)/(tests+3), gate at >= 0.65 | **Discounting** of an unreliable source (reliability factor); **contextual discounting**; reliability-aware gating; fixed class-fusion weight | Elouedi/Mellouli/Smets 2004 (supervised factor); Mercier/Quost/Denoeux 2008; MDPI J. Imaging 2026 semantic gating (proxy-based); MathWorks `ClassFusionWeight` (fixed) | Ours sets the reliability factor online with no labels, from a perturbation probe. That part we did not find elsewhere. The 1-in-3 starting prior keeps the gate closed by default. The thresholds were picked while looking at the same runs. |
| Vote purity >= 0.7 | Accept evidence only if it lowers identity entropy (a decisiveness gate) | Hwang et al. 2007 | Same blind spot as theirs: a confident wrong vote lowers entropy the most, so it passes. |
| 3B picks the right-hand twin 75%, 7B 60% | **Spatial / position bias**; label or side prior ("left fallback"); **similar-object interference**; hard distractor | Cui et al. 2026 (Qwen2.5-VL-3B says "left" 71.0% vs 47.8% gold); Zhu et al. 2025; Chaudhary et al. 2025; Ref-Adv 2026 | Same model family. Same pattern: the smaller model leans harder on a side prior. **Opposite direction**, and a box answer, not a word. A rightward side bias in Qwen grounding is undocumented. |
| "The all-black ball, not the one with a white rim" | Contrastive / negated referring expression against a hard distractor | Ref-Adv (2026); InstanceBench (2026) | 3B mirror-consistent went from 18/40 to 33/40, and 7B from 26/35 to 31/36. This fits InstanceBench, where 90-94% of predictions follow a redirected expression. |
| "Decisive, mirror-consistent and wrong passes both checks" | **Identifiability**; "better than chance" assumption; relative-only bias observability | Dawid & Skene 1979; Platanios et al. 2014; sensor registration ("grid-locking") | This is a known theorem-level limit, not a gap in our design. The mirror makes *view-dependent* bias observable. A bias that survives the mirror stays invisible. |
| Fast detector plus slow VLM that corrects identity | Parallel tracking and verifying; VLM verifier/corrector; System 1 / System 2 | PTAV (ICCV 2017); "When Trackers Fail" (NeurIPS 2026); SOI paper (2025); TrackVLA++ | They treat the VLM as the authority. We treat it as a sensor that may be biased, and we weight its votes by how reliable it has proven. We found no tracker paper that does this. |

## Is mirror consistency a known reliability check?

- **Flip TTA as a confidence signal is old.** Bahat & Shakhnarovich apply label-preserving transforms such as horizontal flip to each test image and estimate confidence from the resulting set. Combined with max-softmax, this beats max-softmax alone for selective classification ([arXiv 2006.16705](https://arxiv.org/abs/2006.16705), arXiv only, no peer-reviewed venue found). Wang et al. treat TTA as Monte Carlo sampling over image transforms for segmentation uncertainty ([arXiv 1807.07356](https://arxiv.org/pdf/1807.07356)). ValUES (ICLR 2024) argues that this measures epistemic, not aleatoric, uncertainty ([arXiv 2401.08501](https://arxiv.org/pdf/2401.08501)). For detectors, CALD scores images by how much the boxes disagree between the original and an augmented copy, for active learning ([CVF](https://openaccess.thecvf.com/content/CVPR2022W/L3D-IVU/html/Yu_Consistency-Based_Active_Learning_for_Object_Detection_CVPRW_2022_paper.html)). We did not confirm that its augmentation is a flip.
- **The nearest "flip as a trust gate" is Kundu et al. (CVPR 2022).** They keep a pseudo-label only if the pose prediction is consistent under an image flip ([CVF](https://openaccess.thecvf.com/content/CVPR2022/papers/Kundu_Uncertainty-Aware_Adaptation_for_Self-Supervised_3D_Human_Pose_Estimation_CVPR_2022_paper.pdf)). Their gate is per-sample, used during training, and costs extra passes. Ours is a running score, used at run time, and costs nothing extra.
- **Agreement under a transform tracks accuracy, but only over a whole dataset.** Deng, Gould & Zheng's "Effective Invariance" correlates strongly with accuracy across about 150 ImageNet models ([arXiv 2207.07065](https://arxiv.org/pdf/2207.07065)). Agreement-on-the-line estimates out-of-distribution accuracy from how often models agree ([arXiv 2206.13089](https://arxiv.org/pdf/2206.13089)). These results justify using consistency as a reliability proxy. They are offline and population-level, and nobody has shown how fast they converge at our small, online sample sizes.
- **VLM reliability from consistency exists, at extra cost.** Khan & Fu re-ask rephrased questions and count agreement to flag unreliable answers (CVPR 2024, [arXiv 2404.10193](https://arxiv.org/abs/2404.10193)). VL-Uncertainty perturbs prompts and blurs images, and reports that plain resampling fails because LVLMs repeat the *same* hallucination ([arXiv 2411.11919](https://arxiv.org/abs/2411.11919)). Both use perturbations that should *not* change the answer. Ours uses one that should flip the answer's image coordinates but not the object it names, which is a sharper test of position bias.
- **Mirrors are used on VLMs, but for training or diagnosis.** SVQA-R1 uses mirror-flip consistency as an RL reward ([arXiv 2506.01371](https://arxiv.org/abs/2506.01371)). Cui et al. use real horizontal flips, and mirrored ViT position ids, to find where Qwen2.5-VL encodes left/right ([arXiv 2611.14060](https://arxiv.org/abs/2611.14060)). Neither turns the flip into a test-time reliability score.
- **The closest analogue overall is the LLM judge swap test.** Wang et al. define the conflict rate as the share of verdicts that change when two responses swap places. For GPT-4 it was 46.3% on one closely matched pair and 5.0% on a lopsided one ([arXiv 2305.17926](https://arxiv.org/pdf/2305.17926)). MT-Bench finds that position bias "is more noticeable for models with close performance" and proposes a rule: declare a win only if it holds in both orders ([arXiv 2306.05685](https://arxiv.org/abs/2306.05685)). Our near-identical twin is the visual version of a "close pair". Shi et al. warn that a judge can be highly consistent and still biased ([arXiv 2406.07791](https://arxiv.org/abs/2406.07791)).
- **Online self-checks in tracking are classic, but they don't alternate views.** Forward-backward error tracks forward and then back, and flags failure when the two paths diverge ([Kalal et al. 2010](https://dspace.cvut.cz/bitstream/handle/10467/9553/2010-forward-backward-error-automatic-detection-of-tracking-failures.pdf?sequence=1)). PerSyS checks consistency across perception modules at run time ([arXiv 2011.07010](https://arxiv.org/abs/2011.07010)). A 2026 MOT paper gates a CLIP cue by an online reliability score, but it builds that score from proxies (detection confidence, motion, crowding), not from a perturbation ([MDPI](https://www.mdpi.com/2313-433X/12/9/449)).
- **The online, few-probe flavour has a text precedent.** PriDe estimates an LLM's option-position prior by permuting a few samples, then removes it from later ones. It spends dedicated queries on those probes ([arXiv 2309.03882](https://arxiv.org/pdf/2309.03882)).

## VLM position bias is documented, including in Qwen2.5-VL

- **Our model has a measured side prior.** Cui et al. report that Qwen2.5-VL-3B answers "left" on 71.0% of CV-Bench left/right items, against 47.8% in the gold labels. When the vision encoder's width position code is removed, 99.2% of its answers collapse to "left". Mirroring that code reproduces the real-flip answer on 84.3-93.2% of items across models, while LLM-side mirrors change under 3% ([arXiv 2611.14060](https://arxiv.org/abs/2611.14060)). The authors flag a confound: in CV-Bench, "left" is always option A, so part of this is an option-order prior.
- **The size pattern matches ours; the direction does not.** In Cui et al., the 3B kept the same answer on a flipped image 46.0% of the time (it failed to follow the flip), against 8.6% for the 7B. Our 3B failed to follow the mirror on 22 of 40 scenes and our 7B on 9 of 35. The task and output format differ (word answer vs box), so this is the same ballpark, not a replication. Their prior points left and ours points right. A 2026 snippet-only study finds a rightward default when models pick an arrow at random ([arXiv 2606.05874](https://arxiv.org/pdf/2606.05874)). So the direction may depend on the task and the output format.
- **Other papers measure position effects in Qwen2.5-VL.** Accuracy changes with where content sits in a 3x3 grid (across-position variance: Qwen2.5-VL-7B 1.54, LLaVA-1.6 14.93). Those authors place the bias in the LLM, not the vision encoder, which partly conflicts with Cui et al. ([arXiv 2509.21984](https://arxiv.org/html/2509.21984v2)). Qwen2.5-VL-7B described the left image of a side-by-side pair first 97% of the time, in a small 50-pair test ([arXiv 2512.18231](https://arxiv.org/html/2512.18231v1)).
- **Near-identical distractors are a known weak spot.** On Ref-Adv, whose hard distractors partly match the expression, Qwen2.5-VL-72B falls from 92.7% (RefCOCO) to 58.3%, and models "often select the hard distractor". There is no breakdown by side ([arXiv 2602.23898](https://arxiv.org/html/2602.23898)). In InstanceBench, picking the wrong instance causes 73-81% of failures. Using the bare category name costs 37-45 mIoU, which is the analogue of our plain "the black ball". Redirecting the expression moves 90-94% of predictions ([arXiv 2610.09478](https://arxiv.org/html/2610.09478v1)).
- **Small details vanish at low resolution, and zoom is the standard fix.** V* shows attribute accuracy around 51% for GPT-4V. Guided search plus zoom reaches 74.8% ([arXiv 2312.14135](https://arxiv.org/html/2312.14135)). MMVP's "CLIP-blind pairs" are images the encoder sees as near-identical ([arXiv 2401.06209](https://arxiv.org/html/2401.06209v2)). When the white rim is too small to see, the twins become such a pair and only the side prior is left. Lag Lab's 2x crop upscale (commit 7a366cd) is the zoom remedy.
- **Gap.** No paper reports left vs right pick rates between two same-category, near-identical objects in Qwen box or point grounding. Our 75% / 60% numbers have no published counterpart.

## How tracking and fusion handle a slow sensor's identity reliability

- **Identity evidence normally enters with a confusion matrix that is known in advance.** Bar-Shalom, Kirubarajan & Gokberk build the classifier's confusion matrix into the multiframe association likelihood ([MacSphere](https://macsphere.mcmaster.ca/bitstream/11375/9305/1/fulltext.pdf)). MathWorks passes a confusion matrix per detector and blends class cost with kinematic cost through a fixed `ClassFusionWeight` between 0 and 1 ([MathWorks](https://www.mathworks.com/help/fusion/ug/introduction-to-class-fusion-and-classification-aided-tracking.html)). The IMKF states outright: "We assume the distributions p(z_i(t)|c_i(t)) are known" ([IMKF](https://geometry.stanford.edu/lgl_2024/papers/stgo-imkf-06/stgo-imkf-06.pdf)).
- **Identity management keeps a belief matrix and is careful about weak evidence.** Hwang et al. hold a track-to-identity matrix that becomes more uncertain at every mix. They accept "general" (soft) identity evidence only if it lowers average entropy, and they run a short MHT only when the best identity hypothesis falls below a threshold ([Hwang et al. 2007](https://www.mit.edu/~hamsa/pubs/HwangBalakrishnanRoyTomlinJGCD2007.pdf)). This is our purity check, and it has our blind spot: a confident wrong update lowers entropy the most.
- **Late identity evidence is ordinary OOSM practice.** MathWorks warns that if the only sensor reporting class arrives out of sequence, dropping it leaves tracks with no class at all. Their fix is to retrodict the track to the reading's time and then correct it ([MathWorks](https://it.mathworks.com/help/fusion/ug/introduciton-to-out-of-sequence-measurement-handling.html)). Delay-tolerant particle filters cheaply estimate how informative a late reading is and drop the weak ones ([ar5iv 1009.4409](https://ar5iv.arxiv.org/html/1009.4409)). For us, that suggests down-weighting votes whose capture-time position falls between two tracks. We found no paper on retrodicting identity beliefs specifically.
- **Unreliable sources get discounted, but the factor is usually supervised.** In belief-function fusion, a source's mass is mixed toward "don't know" by a reliability factor. Elouedi et al. fit that factor against true values ([dblp](https://dblp.dagstuhl.de/rec/journals/tsmc/ElouediMS04.html)). Contextual discounting lets reliability vary by context ([Mercier et al.](https://www.hds.utc.fr/~quostben/dokuwiki/_media/fr/2007_informationfusion.pdf)). For a side bias, the natural context is "which side the twin is on".
- **Estimating reliability without labels needs redundancy plus an assumption.** Dawid & Skene estimate annotator error rates by EM, with no ground truth ([IDEAS](https://ideas.repec.org/a/bla/jorssc/v28y1979i1p20-28.html)). Platanios et al. show error rates can be recovered exactly from agreement only with "at least three" independent, better-than-chance sources. They add error < 0.5 explicitly "to make our models identifiable" ([UAI 2014](https://www.auai.org/uai2014/proceedings/individuals/313.pdf)). Without that assumption, a source that is consistently wrong looks identical to one that is consistently right with the labels swapped. Our setup has one identity sensor, one kinematic source with no identity, and a synthetic second view of the same model. That is below the threshold, so assuming the VLM is better than chance is unavoidable and should be stated.
- **Sensor registration says the same thing for geometry.** Relative registration "aligns remote data to local data under the assumption that the local data are bias free" ([MacSphere](https://macsphere.mcmaster.ca/handle/11375/20028)). Platform motion can make otherwise hidden biases observable ([J. Navigation](https://resolve.cambridge.org/core/services/aop-cambridge-core/content/view/9BB49AF1E99692691677D21125151759/S0373463313000799a.pdf/analysis-of-mobile-3-d-radar-error-registration-when-radar-sways-with-platform.pdf)). The mirror is our version of moving the platform. It exposes bias that depends on the view and nothing else.
- **Trust without ground truth always leans on a side channel.** Multi-robot trust methods use other robots, cross-validation, or physical "trust observations", and they state observability limits ([arXiv 2209.12285](https://arxiv.org/pdf/2209.12285), [arXiv 2403.16956](https://arxiv.org/abs/2403.16956), [arXiv 2610.14530](https://arxiv.org/pdf/2610.14530)).
- **"Slow corrects fast" systems assume the slow side is right.** PTAV runs a fast tracker with a slower verifier and keeps a buffer so it can trace back ([arXiv 1708.00153](https://arxiv.org/pdf/1708.00153)). "When Trackers Fail" adds VLM verification and correction agents to SAM3 ([arXiv 2610.15929](https://arxiv.org/pdf/2610.15929), abstract only). The SOI paper uses large VLMs against similar-object interference, and its trackers "immediately re-drift once mask-based guidance is removed" ([arXiv 2508.09524](https://arxiv.org/html/2508.09524v2)). TrackVLA++ gates updates to its target memory ([arXiv 2510.07134](https://arxiv.org/html/2510.07134v1)). None of them models the VLM's own error rate. None reports our failure, where a biased VLM drags a correct fast tracker onto the decoy.

## Baselines the mirror test should be compared against

- **Token-probability confidence is nearly free, but it can't see a confident bias.** On Hugging Face, `output_scores=True` plus `compute_transition_scores` gives per-token logprobs with greedy decoding ([HF docs](https://huggingface.co/docs/transformers/v4.44.2/en/internal/generation_utils)). For box answers the signal is weak. On Qwen3-VL-8B, the last-token logprob gave 69.0 hallucination AUROC, against 89.0 for an attention-in-box method that needs an extra pass. Only the first coordinate digit carries much signal ([arXiv 2607.05978](https://arxiv.org/abs/2607.05978)). For categorical answers it is stronger: AUROC 0.92 on clean images for Qwen2-VL-2B, against 0.49 for verbalized confidence. That study is single-author and small ([arXiv 2607.22034](https://arxiv.org/html/2607.22034)). A model that confidently prefers the right-hand ball scores high on its wrong answers too.
- **Verbalized confidence is a straw man.** VLMs state high, near-constant confidence, and Qwen2-VL-2B's error detection with it sat around AUROC 0.5 ([arXiv 2607.22034](https://arxiv.org/html/2607.22034), [arXiv 2405.02917](https://arxiv.org/abs/2405.02917)).
- **Self-consistency sampling catches random errors, not steady ones.** Semantic entropy targets "confabulations", errors that are "arbitrary" ([Nature 2024](https://www.nature.com/articles/s41586-024-07421-0)). GUI-RC votes over sampled boxes and gains 2-3% on ScreenSpot ([arXiv 2508.05615](https://arxiv.org/abs/2508.05615)). It costs about K generations. A model that always picks the right-hand ball agrees with itself every time. That conclusion is reasoned, not measured: we found no paper that tests sampling against systematic position bias in grounding.
- **Ensembles help only when members err differently.** Prompt or rephrasing ensembles of one model share its bias ([arXiv 2404.10193](https://arxiv.org/abs/2404.10193)). 3B vs 7B agreement is the most informative ensemble here, because their side biases differ in size (75% vs 60%). It costs a second model in memory, and shared training data may correlate their errors.
- **Swapped inputs are the mirror test's direct relatives.** Two versions apply:
  - **Synchronous flip pair:** query the frame and its mirror together, and accept only if both name the same ball. This is MT-Bench's "win in both orders" rule. It doubles the queries but removes the scene-change confound.
  - **PriDe-style correction:** estimate the side prior once from a few mirrored pairs, then subtract it from the logits ([arXiv 2309.03882](https://arxiv.org/pdf/2309.03882)).

  A 2026 paper predicts swap flips from activations in a single pass ([arXiv 2610.07115](https://arxiv.org/pdf/2610.07115)).
- **Conformal prediction is a wrapper, not a rival.** It turns any of these scores into {A}, {B} or {A, B} (abstain), with a coverage guarantee, given a labelled calibration set ([arXiv 2402.14418](https://arxiv.org/abs/2402.14418)). The guarantee assumes exchangeable data, and consecutive robot frames break that.

| Baseline | Extra cost per answer | Should it catch a steady side bias? |
|---|---|---|
| First-digit logprob margin | none (logits already there) | No: it is confident when biased |
| Mirror test (ours) | none; a vote waits one frame | Yes, if the bias depends on the view |
| Synchronous flip pair | +1 query | Yes, without the scene-change confound |
| K-sample vote share | about K-1 generations | No |
| 3B vs 7B agreement | +1 query on a second model | Partly: their biases differ in size |
| Verbalized confidence | +1 short query | No |
| PriDe-style prior subtraction | a few calibration probes | Yes, if the prior is stable |

The last column is the notes' prediction from how each method works, not a measurement.

## What this means for Lag Lab

1. **The honest verdict on novelty.**
   - **Not new:** checking whether a choice follows the content when positions swap (judge position consistency, flip TTA, metamorphic testing). Also not new: that small Qwen2.5-VL models have a side prior, that a confident wrong source passes a decisiveness gate, and that consistent wrongness can't be detected without a reference.
   - **Apparently new (no precedent found):**
     - Amortising the flip into the production stream, so that consecutive answers are free tests.
     - Turning those tests into a running reliability score that gates a slow sensor's identity votes inside a tracker.
     - Treating the VLM as a *possibly biased identity sensor*, where VLM-tracking papers treat it as an authority.
   - **Caveat on "new":** each researcher ran only about 25 searches. Control-theory "active fault diagnosis" and "auxiliary signal design", which deliberately perturb a component's input to diagnose it, were not searched, and neither were patents.
   - **Suggested description:** "an interleaved metamorphic (equivariance) check on a black-box VLM: the image-space version of LLM-judge position consistency, computed at no extra cost, used as an online discounting factor on its identity votes."
2. **What our evidence does and doesn't show.**
   - **Shown:** ungated identity did harm live (3B failed 5 of 10 runs, 7B 3 of 15) even though the fast detector was never fooled. The gate stopped that harm.
   - **Not shown live:**
     - The gate never had a chance to *help*. Identity had nothing to fix live.
     - The 3B's 0 of 10 failures came from identity staying off.
     - The 7B passed on 6 of 15 runs with no harm, which is not the same as a benefit.
   - **Bench result:** the bench's 277 s -> 13 s shows *identity* helping when the fast side is fooled. That is identity's value, not the gate's.
   - **Weak spots:** thresholds 0.65, 0.7 and the 1-in-3 prior were chosen on the same runs, and there are 5 seeds per condition.
3. **Comparisons to run (offline first, on the twin recordings).** Gate each vote with each of these:
   - (a) first-digit logprob margin
   - (b) mirror test as deployed
   - (c) (a) AND (b)
   - (d) synchronous same-frame flip pair
   - (e) K=5 sampled-box vote share
   - (f) 3B vs 7B agreement
   - (g) verbalized confidence, as a floor

   Report error-detection AUROC, accepted-vote error rate at matched coverage, and seconds per accepted vote. Measure, don't guess, the logprob and batched-sampling overheads on the GPU box.
4. **Experiments that would make the claim stand up.**
   - **Split the scene-change confound out.** Compare interleaved vs synchronous flip pairs on the same frames. Also measure mirror disagreement with the camera and balls still, and with no twin in view.
   - **Get a live case where the fast detector *is* fooled**, for example the twins crossing or being swapped behind an occluder. Without it, the gate's live benefit is unproven.
   - **Hold out the thresholds.** Pick 0.65 / 0.7 / the prior on one set of seeds, then test on fresh seeds. Add seeds beyond 5, report intervals, and plot a threshold sweep instead of a single point.
   - **Build the known failure on purpose.** Use a scene where the VLM is wrong by *appearance* (for example, swap which ball has the rim relative to the prompt). Show that both checks pass it, so the limit is demonstrated rather than only stated.
   - **Split the remaining wrong answers by side** under the descriptive prompt. This shows whether the prompt removes the side bias or only dilutes it.
5. **Principled upgrades to try.**
   - Replace the fixed vote weight with an estimated two-class confusion model, Dawid-Skene style, using the fast tracker's motion continuity as the second source. Two sources still need a prior.
   - Use contextual discounting by twin side.
   - Weight each vote by how ambiguous its capture-time association was.
   - A PriDe-style side-prior subtraction is a cheap alternative or complement to gating.

**Sourcing gaps and flags.**
- **The key source is very new and unreviewed.** Cui et al. (arXiv 2611.14060, dated 10 Nov 2026, two weeks before this research) carries most of the Qwen-specific claims. It is a preprint and hasn't been replicated. Title, authors, date and the 84.3-93.2% figure were checked against the abstract; the 71.0%, 46.0% and 99.2% figures come from sections 4.1-4.2, read only through a summary.
- **Many other sources are 2025-2026 arXiv preprints.**
- **Read only as abstracts or search snippets:**
  - SpinBench, SAGE, "Visuals Lie, Consistency Speaks", "Belief Consistency" (2606.00318), the GPT-4V cartoon flip study, 2606.01914, 2606.05874
  - The multi-image position-bias papers (2503.13792, 2605.11591, 2511.11216, 2601.12809)
  - MAttNet / Cops-Ref location-word figures, "Words or Vision", HumaniBench, 2603.12788, 2503.15426, the Qwen GitHub issue #721, "VLMs are Biased" (2505.23941)
  - LT-VLA, CST-WM, and "When Trackers Fail" (abstract)
  - The Qwen2.5-VL tech report's lack of failure analysis (a search summary)
- **Cited from memory, not re-fetched:** Kadavath et al., Guo et al., Xiong et al., Tian et al., Lin et al., Wang et al. self-consistency, Kuhn et al. semantic entropy, SelfCheckGPT, deep ensembles, the conformal background papers, and Qwen's single-digit number tokenization. The venues for MMVP, V*, "VLMs are blind", HR-Bench and DeepSORT are also from memory.
- **Fetch blocked:** Ayhan & Berens (OpenReview) and the Nature semantic-entropy AUROC tables.
- **Secondary source:** the "two sensors ambiguous, three observable" registration claim comes from a slide deck.
- **Odd or unverifiable details in sources, not repeated as fact:**
  - The InstanceBench page names models "Qwen3.8-27B" and "Gemini-3.8-Flash", which could not be cross-checked.
  - The MTLA abstract says "88B" while its experiments use an 8B model.
  - Models named "Gemma-4", "Gemini 3 Pro" and "GPT-5 Nano" appear in sources and were not checked.
  - Zhu et al. has table inconsistencies.
  - VL-Uncertainty's headline gains came from a third-party summary.
  - The two sets of notes disagree on Pezeshkpour & Hruschka's order-sensitivity range (13-75% vs 13-85%).
  - Wang et al.'s conflict-rate numbers were read by one researcher and marked unverified by two others.

## Sources

- https://arxiv.org/abs/2611.14060 (preprint, Nov 2026)
- https://arxiv.org/html/2611.14060
- https://arxiv.org/abs/2306.05685
- https://arxiv.org/pdf/2305.17926
- https://aclanthology.org/2024.acl-long.511
- https://arxiv.org/abs/2406.07791
- https://arxiv.org/pdf/2309.03882
- https://iclr.cc/virtual/2024/poster/17638
- https://arxiv.org/pdf/2308.11483
- https://aclanthology.org/2024.findings-naacl.130.pdf
- https://arxiv.org/pdf/2610.07115
- https://arxiv.org/abs/2006.16705
- https://arxiv.org/pdf/1807.07356
- https://pmc.ncbi.nlm.nih.gov/articles/PMC6783308
- https://openreview.net/forum?id=rJZz-knjz (blocked; not read)
- https://arxiv.org/pdf/2401.08501
- https://proceedings.mlr.press/v124/lyzhov20a.html
- https://proceedings.neurips.cc/paper_files/paper/2019/file/d0f4dae80c3d0277922f8371d5827292-Paper.pdf
- https://openaccess.thecvf.com/content/CVPR2022W/L3D-IVU/html/Yu_Consistency-Based_Active_Learning_for_Object_Detection_CVPRW_2022_paper.html
- https://openaccess.thecvf.com/content/CVPR2022/papers/Elezi_Not_All_Labels_Are_Equal_Rationalizing_the_Labeling_Costs_for_CVPR_2022_paper.pdf
- https://arxiv.org/html/2509.12871v1
- https://arxiv.org/html/2510.16118v1
- https://openaccess.thecvf.com/content/CVPR2022/papers/Kundu_Uncertainty-Aware_Adaptation_for_Self-Supervised_3D_Human_Pose_Estimation_CVPR_2022_paper.pdf
- https://arxiv.org/pdf/2207.07065
- https://proceedings.mlr.press/v139/deng21a.html
- https://arxiv.org/pdf/2206.13089
- https://arxiv.org/abs/1708.08559
- https://arxiv.org/abs/2011.07010
- https://arxiv.org/abs/2404.10193
- https://arxiv.org/abs/2411.11919
- https://arxiv.org/abs/2506.01371
- https://www.merl.com/publications/docs/TR2025-168.pdf (snippet only)
- https://arxiv.org/pdf/2605.18162 (snippet only)
- https://arxiv.org/abs/2507.20174
- https://arxiv.org/abs/2310.19785
- https://arxiv.org/pdf/2403.15048 (snippet only)
- https://arxiv.org/html/2606.17389 (snippet only)
- https://dspace.cvut.cz/bitstream/handle/10467/9553/2010-forward-backward-error-automatic-detection-of-tracking-failures.pdf?sequence=1
- https://www.mdpi.com/2313-433X/12/9/449
- https://arxiv.org/html/2606.00318 (snippet only)
- https://arxiv.org/html/2509.21984v2
- https://arxiv.org/html/2512.18231v1
- https://arxiv.org/html/2606.01914 (snippet only)
- https://arxiv.org/pdf/2606.05874 (snippet only)
- https://arxiv.org/abs/2503.13792 (abstract only)
- https://arxiv.org/html/2602.23898
- https://arxiv.org/html/2610.09478v1 (partial; odd model names)
- https://arxiv.org/pdf/1801.08186 (snippet only)
- https://arxiv.org/abs/2503.02199 (abstract only)
- https://arxiv.org/html/2401.06209v2
- https://arxiv.org/abs/2407.06581
- https://arxiv.org/html/2312.14135
- https://arxiv.org/abs/2408.15556
- https://arxiv.org/pdf/2505.11454 (snippet only)
- https://arxiv.org/pdf/2502.13923
- https://www.mit.edu/~hamsa/pubs/HwangBalakrishnanRoyTomlinJGCD2007.pdf
- https://geometry.stanford.edu/lgl_2024/papers/stgo-imkf-06/stgo-imkf-06.pdf
- https://roboticsproceedings.org/rss02/p29.html
- https://geometry.stanford.edu/lgl_2024/papers/g-impss-08/g-impss-08.pdf
- https://macsphere.mcmaster.ca/bitstream/11375/9305/1/fulltext.pdf
- https://www.mathworks.com/help/fusion/ug/introduction-to-class-fusion-and-classification-aided-tracking.html
- https://it.mathworks.com/help/fusion/ug/introduciton-to-out-of-sequence-measurement-handling.html
- https://de.mathworks.com/help/fusion/ug/handle-out-of-sequence-measurements-in-multisensor-tracking-systems.html
- https://ar5iv.arxiv.org/html/1009.4409
- https://ideas.repec.org/a/bla/jorssc/v28y1979i1p20-28.html
- https://www.jmlr.org/papers/v17/14-511.html
- https://www.auai.org/uai2014/proceedings/individuals/313.pdf
- https://arxiv.org/pdf/1705.07086v1.pdf
- https://dblp.dagstuhl.de/rec/journals/tsmc/ElouediMS04.html
- https://www.hds.utc.fr/~quostben/dokuwiki/_media/fr/2007_informationfusion.pdf
- https://arxiv.org/pdf/2209.12285
- https://arxiv.org/abs/2403.16956
- https://arxiv.org/html/2507.17875v1
- https://arxiv.org/pdf/2610.14530
- https://macsphere.mcmaster.ca/handle/11375/20028
- https://www.slideshare.net/slideshow/fixed-sensors/49286348 (slide deck; secondary)
- https://resolve.cambridge.org/core/services/aop-cambridge-core/content/view/9BB49AF1E99692691677D21125151759/S0373463313000799a.pdf/analysis-of-mobile-3-d-radar-error-registration-when-radar-sways-with-platform.pdf
- https://arxiv.org/pdf/1708.00153
- https://arxiv.org/pdf/1703.07402
- https://arxiv.org/html/2508.09524v2
- https://arxiv.org/pdf/2610.15929 (abstract only)
- https://arxiv.org/pdf/2503.16538
- https://arxiv.org/html/2510.07134v1
- https://neurips.cc/virtual/2026/poster/154031 (snippet only)
- https://arxiv.org/pdf/2609.06302 (snippet only)
- https://arxiv.org/abs/2607.05978
- https://arxiv.org/html/2607.22034
- https://arxiv.org/html/2603.23455v1
- https://arxiv.org/abs/2402.14418
- https://arxiv.org/abs/2405.02917
- https://huggingface.co/docs/transformers/v4.44.2/en/internal/generation_utils
- https://discuss.huggingface.co/t/announcement-generation-get-probabilities-for-generated-output/30075
- https://www.nature.com/articles/s41586-024-07421-0 (tables not retrieved)
- https://arxiv.org/abs/2508.05615
- https://arxiv.org/abs/2203.11171 (from memory)
- https://arxiv.org/abs/2302.09664 (from memory)
- https://arxiv.org/abs/1612.01474 (from memory)
- https://arxiv.org/abs/2107.07511 (from memory)
