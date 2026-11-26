# Identity evidence and sensor reliability in multi-target tracking and fusion: prior art against our voting and gating method

Context being compared: a fast 30 Hz detector reports unlabelled candidate blobs, and the layer keeps one track per blob. A slow VLM answers 1-3 s late with the target's position at capture time. Each answer votes, out of sequence, for the track nearest at that capture time. Decaying scores pick the target, and "nothing here" answers vote against tracks. The failure: a VLM with a position bias drags a correct fast tracker onto the decoy. The fix gates votes on an online mirror-consistency score and a purity (decisiveness) check. Our claim: a sensor that is decisive, consistent and wrong cannot be detected without ground truth.

## Q1. Joint tracking and classification (JTC), feature/attribute-aided tracking, identity management in MTT

### Takeaway
The standard literature handles identity evidence in one of two ways. Either it is a likelihood term in data association, using a confusion matrix that is known a priori (Bar-Shalom et al. 2005; MathWorks class fusion; IMKF's known p(z^I|c)), or it is a "local information" update to a track-to-identity belief matrix (Hwang/Balakrishnan/Tomlin; Schumitsch/Thrun/Guibas). Neither line estimates the identity sensor's reliability online; both take it as given. Our vote accumulator is structurally the IMKF's additive log-evidence matrix, collapsed to a single "is-target" row, with an implicit fixed confusion model.

### Cited Findings
- **Hwang, Balakrishnan, Roy, Tomlin, "Multiple-Target Tracking and Identity Management with Application to Aircraft Tracking," J. Guidance, Control, and Dynamics 30(3), May-June 2007, DOI 10.2514/1.27366.**
  - Combines a JPDA-based association step with an "identity-mass flow" identity management algorithm and a residual-mean IMM tracker. The combination is called MTIM. — [Hwang et al. 2007 PDF](https://www.mit.edu/~hamsa/pubs/HwangBalakrishnanRoyTomlinJGCD2007.pdf)
  - Identity is held in an N x N doubly stochastic *identity belief matrix* B(k), where B_ij is the probability that target j has label i. It evolves by a *mixing matrix* M(k), B(k) = B(k-1)M(k). Lemma 1 proves that mixing never decreases average entropy. — [Hwang et al. 2007](https://www.mit.edu/~hamsa/pubs/HwangBalakrishnanRoyTomlinJGCD2007.pdf)
  - "Local information" means identity evidence from attribute sensors, such as shape from vision or acoustic noise characteristics. It arrives as a column update: the target's column is *replaced* by the local distribution, and the rest of the matrix is re-made doubly stochastic by Sinkhorn scaling. — [Hwang et al. 2007](https://www.mit.edu/~hamsa/pubs/HwangBalakrishnanRoyTomlinJGCD2007.pdf)
  - Two kinds of local information: "identity-type" (certain, a unit column vector) and "general" (a stochastic column vector). General local information can *increase* entropy. Their worked example: B = [[0.8,0.2],[0.2,0.8]] has entropy 0.5004, and after column 2 is updated to [0.3,0.7] it has 0.6109. So "we only incorporate general local information if the doubly stochastic matrix after the Sinkhorn scaling has a smaller average entropy than before." — [Hwang et al. 2007](https://www.mit.edu/~hamsa/pubs/HwangBalakrishnanRoyTomlinJGCD2007.pdf)
  - When no attribute sensor exists, they *generate* local information with MHT over a short window. This is triggered only when "the probability of the most likely identity association for a target is below a preset threshold." — [Hwang et al. 2007](https://www.mit.edu/~hamsa/pubs/HwangBalakrishnanRoyTomlinJGCD2007.pdf)
  - Earlier versions: ACC 2004 ("...in clutter, with application to aircraft tracking," pp. 3422-3428) — [MIT AeroAstro listing](https://aeroastro.mit.edu/publications/i-hwang-h-balakrishnan-k-roy-c-tomlin-multiple-target-tracking-and-identity-management-in-clutter-with-application-to-aircraft-tracking-american-control-conference-2004-3422-3428-vol-4). A distributed sensor-network version appeared at CDC 2004 (pp. 728-734) — [MIT AeroAstro listing](https://aeroastro.mit.edu/publications/balakrishnan-h-hwang-inseok-roy-k-tomlin-c-a-distributed-multiple-target-identity-management-algorithm-in-sensor-networks-ieee-conference-on-decision-and-control-cdc-2004-728-734-vo)
- **Schumitsch, Thrun, Guibas, Olukotun, "The Identity Management Kalman Filter (IMKF)," Robotics: Science and Systems II, 2006.**
  - A "probabilistic information matrix" Ω links world entities to internal tracks. "The ij-th element of Ω(t) represents the strength of our evidence that track i is associated with identity j." It scales quadratically in N, avoiding the N! association space. — [IMKF PDF](https://geometry.stanford.edu/lgl_2024/papers/stgo-imkf-06/stgo-imkf-06.pdf); [RSS proceedings](https://roboticsproceedings.org/rss02/p29.html)
  - Identity update: "We assume that the entities each have a signature and the measurements contain some identity information... We assume the distributions p(z_i(t)|c_i(t)) are known for all i." The identity sensor's likelihood model (its confusion model) is assumed *known*, not learned. — [IMKF PDF](https://geometry.stanford.edu/lgl_2024/papers/stgo-imkf-06/stgo-imkf-06.pdf)
  - The algorithm is Ω(t) = exp(T log Ω(t-1)) for mixing, then the refinement Ω(t) ← Ω(t) + log ξ(t). Identity evidence is *added as log-likelihood*, so it accumulates along each track. — [IMKF PDF](https://geometry.stanford.edu/lgl_2024/papers/stgo-imkf-06/stgo-imkf-06.pdf)
  - The predecessor, the "Information-form data association filter" (Schumitsch, Thrun, Bradski, Olukotun, NeurIPS 2005), describes the matrix as a non-normalized log-probability with rows for identities and columns for tracks. — [NeurIPS 2005 PDF](https://papers.neurips.cc/paper_files/paper/2005/file/98d8a23fd60826a2a474c5b4f5811707-Paper.pdf)
- **Guibas survey** (identity management for multi-target tracking): it calls identity management related to, but distinct from, classical data association, set in distributed data fusion. — [Guibas, Stanford PDF](https://geometry.stanford.edu/lgl_2024/papers/g-impss-08/g-impss-08.pdf)
- **Bar-Shalom, Kirubarajan, Gokberk, "Tracking with classification-aided multiframe data association," IEEE Trans. Aerospace and Electronic Systems, 2005, DOI 10.1109/TAES.2005.1541436** (earlier version: SPIE 5204, 2003, pp. 131-142). "A 'confusion matrix' models the sensor's classification capability". The multiframe association likelihood "is developed to include the classification results based on the confusion matrix that specifies the accuracy of the target classifier", in both 2-D and multiframe (S-D) assignment. The benefit shows up under kinematic association ambiguity. — [McMaster record](https://experts.mcmaster.ca/display/publication143872); [MacSphere full text](https://macsphere.mcmaster.ca/bitstream/11375/9305/1/fulltext.pdf)
- **MathWorks Sensor Fusion and Tracking Toolbox, "Introduction to Class Fusion and Classification-Aided Tracking"** (current product doc):
  - `trackerJPDA` with `ClassFusionMethod="Bayes"` and a uniform class prior. Each detector's confusion matrix is passed in `ObjectClassParameters`.
  - `ClassFusionWeight` in [0,1] blends kinematic and class costs in association: 0 is kinematics only, 1 is classification only.
  — [MathWorks doc](https://www.mathworks.com/help/fusion/ug/introduction-to-class-fusion-and-classification-aided-tracking.html)
- **Vo & Vo, "Tracking, identification, and classification with random finite sets," SPIE 8745, 2013.** A unified Bayesian recursion over labeled RFS in which the posterior carries both kinematic state and class. — [SPIE](https://neurophotonics.spiedigitallibrary.org/conference-proceedings-of-spie/8745/87450D/Tracking-identification-and-classification-with-random-finite-sets/10.1117/12.2015370.full)
- Related RFS JTC work, both arXiv:
  - Joint detection, tracking and classification with radar plus ESM over labeled RFS — [arXiv 1807.02267](https://pdf.arxiv.org/pdf/1807.02267)
  - Multi-sensor Bernoulli JDTC, noting that joint class and kinematic-mode estimation improves both — [arXiv 2109.11259](https://arxiv.org/pdf/2109.11259v1.pdf)
- Multi-INT identity fusion: "identity information is not handled like kinematic data", and the usual simplifications "not applicable for identity data." — [GMU C4I paper 1570114513](https://c4i.gmu.edu/~pcosta/F15/data/fileserver/file/472055/filename/Paper_1570114513.pdf)

### Inferences
- **Mapping to our method.** Each of our tracks has one score. A VLM vote adds to the score of the nearest track, and a "nothing here" answer subtracts. This is the IMKF refinement Ω ← Ω + log ξ restricted to a single identity (the target). The vote weight plays the role of log[P(answer near track i | i is target) / P(answer near track i | i is not target)]. Score decay plays the role of the mixing/entropy-increase step (Hwang Lemma 1, IMKF's exp(T log Ω)). So the classical framework says our vote weight *should* come from the VLM's confusion model. A fixed vote weight implicitly assumes a fixed, symmetric reliability.
- **The purity check has a classical analogue.** Hwang et al. accept "general" local information only when it reduces belief-matrix entropy, a decisiveness gate. But an entropy-reduction gate *accepts* confidently wrong evidence: a unit-vector "identity-type" update on the wrong target lowers entropy maximally. This matches our observation that purity alone cannot catch a decisive, wrong VLM.
- **What the classical systems leave out.** Bar-Shalom/Kirubarajan, MathWorks and the IMKF all take the confusion matrix or likelihood as a known, offline-calibrated input. None of them estimates online whether the identity sensor is systematically biased toward a decoy. That is the gap our mirror-consistency gate fills.
- **The weight knob has an existing name.** MathWorks's `ClassFusionWeight` is a fixed, global analogue of our gate: a scalar on how much identity evidence moves association. Ours is adaptive.

### Gaps
- I did not get the full Bar-Shalom/Kirubarajan/Gokberk 2005 likelihood derivation, or which confusion-matrix values they tested.
- I did not verify Blackman & Popoli (1999) or Bar-Shalom/Willett/Tian (2011, YBS Publishing) chapters on feature-aided tracking first-hand. They are standard references, but they are not cited here as fact.
- I found no MHT/JPDA paper that adapts the confusion matrix online during tracking.

## Q2. Confusion-matrix classification fusion and estimating the confusion matrix online without ground truth

### Takeaway
Bayesian identity fusion needs a confusion matrix. The unsupervised ways to estimate one (Dawid-Skene EM, spectral Dawid-Skene, Platanios agreement rates) all need several *conditionally independent* sources, typically at least 3, plus a "better than chance" assumption to break a label-permutation symmetry. With one sensor, which is our case, the confusion matrix is not identifiable. A sensor that is consistently wrong is the mirror image of one that is consistently right. This is the formal version of our "decisive, consistent and wrong" claim.

### Cited Findings
- **Dawid & Skene, "Maximum Likelihood Estimation of Observer Error-Rates Using the EM Algorithm," Applied Statistics (JRSS-C) 28(1):20-28, 1979, DOI 10.2307/2346806.**
  - A model that "allows individual error-rates to be estimated for polytomous facets even when the patient's 'true' response is not available."
  - EM is "a slow but sure way" to get the MLE.
  - This is the base of crowdsourcing annotator-reliability models.
  — [RePEc/IDEAS](https://ideas.repec.org/a/bla/jorssc/v28y1979i1p20-28.html); [DOI resolver page](https://zendy.io/title/10.2307/2346806)
- Raykar et al. (JMLR 2010, "Learning from crowds") note that Dawid & Skene (1979) and Smyth et al. (1995) focused on estimating ground truth from multiple noisy labels. Raykar et al. extend this to learning the classifier jointly. — [Raykar et al. JMLR 2010 PDF](https://jmlr2020.csail.mit.edu/papers/volume11/raykar10a/raykar10a.pdf)
- **Zhang, Chen, Zhou, Jordan, "Spectral Methods Meet EM: A Provably Optimal Algorithm for Crowdsourcing," NIPS 2014; JMLR 17, 2016.** The Dawid-Skene log-likelihood is non-convex. A spectral initialisation followed by EM gives the optimal convergence rate up to a log factor. — [JMLR v17 14-511](https://www.jmlr.org/papers/v17/14-511.html); [arXiv 1406.3824](https://arxiv.org/pdf/1406.3824)
- **Platanios, Blum, Mitchell, "Estimating Accuracy from Unlabeled Data," UAI 2014, PMLR R12:226-235.**
  - Error rates "can be estimated exactly from unlabeled data" from agreement rates "in the case that at least three different approximations to the same function are available", when they "make independent errors and have better than chance accuracy."
  - Their identifiability constraint: "In order to make our models identifiable we add the constraint that e_i ∈ [0, 0.5) ... which simply means that our functions/binary classifiers perform better than chance."
  - Independence can be relaxed by treating the degree of dependence as an optimisation criterion, given "a sufficient number of competing approximations."
  - The results land within a few percent of true accuracy on real data.
  — [PMLR page](https://proceedings.mlr.press/r12/university14g.html); [UAI PDF](https://www.auai.org/uai2014/proceedings/individuals/313.pdf)
- **Platanios, Poon, Mitchell, Horvitz, "Estimating Accuracy from Unlabeled Data: A Probabilistic Logic Approach," NeurIPS 2017.** "When classifiers agree, they are more likely to be correct, and when predictions violate the constraints, at least one classifier must be making an error." The estimates land within a few percent of true accuracy on four datasets. — [NeurIPS 2017](https://proceedings.neurips.cc/paper/2017/hash/95f8d9901ca8878e291552f001f67692-Abstract.html); [arXiv 1705.07086](https://arxiv.org/pdf/1705.07086v1.pdf)
- **MathWorks class fusion.** A per-detector confusion matrix enters the Bayes class update. Soft or ranked classifier outputs can be converted to crisp ones by taking the most likely class. — [MathWorks doc](https://www.mathworks.com/help/fusion/ug/introduction-to-class-fusion-and-classification-aided-tracking.html)

### Inferences
- **The "better than chance" constraint is exactly our blind spot.** In Dawid-Skene and Platanios, a source that systematically picks the other label produces the same agreement statistics as one that is systematically right, once labels are permuted. Identifiability is bought by *assuming* accuracy above 0.5. A VLM that is decisive, self-consistent and systematically on the decoy violates that assumption. No unsupervised agreement method can flag it unless some independent source, such as the fast tracker's kinematic continuity, acts as a reference.
- **The mirror test as a second view.** Our mirror-consistency score works like a constructed second "annotator": the same VLM on a reflected or transformed input, with the expected answer known up to the transform. In Platanios terms it is an agreement rate between two views of one function. Its errors are *not* independent (same model), so by the cited theory it can detect *view-dependent* bias, such as a position or left-right prior, but not view-invariant wrongness. This is consistent with our identifiability claim.
- **The cheapest principled upgrade.** Replace fixed vote weights with a Dawid-Skene-style two-class confusion estimate, P(VLM points at the track | target) vs. P(points at it | non-target). Estimate it with EM over the track-history, using the fast tracker's kinematic continuity as a second, roughly independent source. Two sources is still below Platanios's three, so it needs a prior.

### Gaps
- I found no paper applying Dawid-Skene or Platanios estimation inside a real-time tracker for one slow identity sensor.
- I did not confirm the minimum-worker conditions in Zhang et al. 2014 from the full text.

## Q3. Online sensor trust, reliability and discounting (Dempster-Shafer, multi-robot trust, consistency-based FDI)

### Takeaway
Belief-function fusion handles an unreliable source by *discounting*, mixing its mass toward ignorance by a reliability factor. That factor is classically fitted against *true data values*, so it needs ground truth or a reference (Elouedi, Mellouli, Smets 2004). Contextual discounting (Mercier, Quost, Denoeux) lets reliability differ by context, for example per class or per region. That fits a position-dependent VLM bias. Multi-robot trust methods that work without ground truth replace it with cross-agent consistency, and their guarantees rest on redundancy, extra "trust observations", or observability conditions.

### Cited Findings
- **Elouedi, Mellouli, Smets, "Assessing sensor reliability for multisensor data fusion within the transferable belief model," IEEE Trans. SMC Part B 34(1):782-787, Feb 2004, DOI 10.1109/TSMCB.2003.817056.**
  - The reliability (discounting factor) is the one that "minimiz[es] the distance between the pignistic probabilities computed from the discounted beliefs and the actual values of data". It is supervised.
  - Joint discounting factors are fitted for several sensors whose readings are aggregated.
  - Earlier version: ECSQARU 2001, LNCS 2143, pp. 350-361.
  — [ULB record](https://difusion.ulb.ac.be/vufind/Record/ULB-DIPOT:oai:dipot.ulb.ac.be:2013/166920/Details); [dblp](https://dblp.dagstuhl.de/rec/journals/tsmc/ElouediMS04.html); [Springer 2001](https://link.springer.com/chapter/10.1007/3-540-44652-4_31)
- **Mercier, Quost, Denoeux, "Refined modeling of sensor reliability in the belief function framework using contextual discounting," Information Fusion, 2008.**
  - Extends discounting "to use more detailed reliability information in different contexts". Contextual discounting was first introduced at ECSQARU 2005.
  - Discounting yields a "weakened", less informative belief function.
  — [Quost-hosted PDF](https://www.hds.utc.fr/~quostben/dokuwiki/_media/fr/2007_informationfusion.pdf); [ECSQARU 2005 via Unpaywall](https://unpaywall.org/10.1007%2F11518655_47)
- Pichon et al. describe Elouedi et al.'s approach as "based on the use of confusion matrices", which is a secondary characterisation. They propose and learn further contextual correction mechanisms. — [Pichon et al. IJAR PDF](https://www.lgi2a.univ-artois.fr/~pichon/pdf/contextual_ijar_final.pdf); Mercier, Lefèvre, Delmotte relate contextual discounting to canonical decompositions — [IJAR 2012 PDF](https://www.lgi2a.univ-artois.fr/~lefevre/IJAR%272012.pdf)
- **"Exploiting Trust for Resilient Hypothesis Testing with Malicious Robots"** (reported as IEEE T-RO 2024; arXiv 2209.12285).
  - Proposes an Adversarial GLRT that jointly estimates each robot's trustworthiness from its reports *plus* physical "trust observations", which come from communication signals revealing sender uniqueness. The authors claim it helps even when malicious robots are the majority, thanks to that extra side channel.
  - The same line notes the simple heuristic: a fusion center can flag robots whose reports consistently disagree with the fused decision.
  — [arXiv 2209.12285](https://arxiv.org/pdf/2209.12285); [NSF PAR](https://par.nsf.gov/servlets/purl/10454218); [Princeton record](https://collaborate.princeton.edu/en/publications/exploiting-trust-for-resilient-hypothesis-testing-with-malicious--2/)
- **Hallyburton & Pajic, arXiv 2403.16956 (Mar 2024), Bayesian trust for multi-agent sensor fusion.**
  - Hierarchical Bayesian updating maps measurements to "trust pseudomeasurements" and scores both tracks and agents.
  - Accuracy is "subject to observability limitations", and even small numbers of adversaries significantly weaken the track-existence test.
  — [arXiv 2403.16956](https://arxiv.org/abs/2403.16956)
- **Trust-based assured sensor fusion (arXiv 2507.17875, 2025).** An HMM estimates the trustworthiness of each agent and its information, and fusion is weighted by it. Ground truth was used only to build the evaluation dataset. — [arXiv 2507.17875](https://arxiv.org/html/2507.17875v1)
- **"Who to Trust in Multi-Robot Systems: Joint Robot and Object Hypothesis Trust Inference via Neural-Symbolic Cross-Validation" (arXiv 2610.14530, 2026 preprint).** Infers trust by cross-validating robots' object reports against each other, without ground-truth object identities. — [arXiv 2610.14530](https://arxiv.org/pdf/2610.14530)

### Inferences
- **Our gate as discounting.** Our gate is Shafer discounting with an *online, unsupervised* reliability α, set from mirror consistency, instead of Elouedi's supervised α. A position-dependent bias argues for *contextual* discounting: reliability per image region, or per "which side of the frame the decoy is on". That is exactly what a mirror test probes.
- **Trust without ground truth needs a side channel.** Every no-ground-truth trust method found leans on redundancy: other robots, cross-validation, the fused consensus, or a physical side channel like the A-GLRT's trust observations. With one slow sensor, the only available "other agent" is the fast tracker itself, or transformed re-queries of the VLM, which is the mirror test. The methods agree that a coordinated or consistent liar is caught only through such a side channel. This supports the identifiability claim.

### Gaps
- I found no classical FDI (fault detection and isolation) reference in this pass that states the analytic-redundancy requirement verbatim. The standard result is that isolating a fault needs at least 3 redundant measurements, while detection needs 2, but it is not cited here.
- I did not verify the volume and pages of Mercier/Quost/Denoeux 2008.

## Q4. Out-of-sequence and delayed identity or classification evidence; retrodiction

### Takeaway
OOSM theory for kinematics is mature: Bar-Shalom's retrodiction, CISI solutions and buffering. Commercial trackers apply it to classification-bearing detections too, by retrodicting the track to the OOSM time and correcting it. I found no paper treating delayed *identity* votes specifically. Our "vote for the track nearest at capture time" is retrodicted association of an attribute measurement.

### Cited Findings
- An OOSM is a measurement that arrives after the tracker has already been updated with a later timestamp. MathWorks notes: "if the OOSM are provided by the only sensor that reports object classification, neglecting the OOSM would result in tracks that have no classification data." The retrodiction workflow retrodicts the track to the OOSM time and corrects it, and it initialises new tracks from unassigned OOSM detections. — [MathWorks OOSM intro](https://it.mathworks.com/help/fusion/ug/introduciton-to-out-of-sequence-measurement-handling.html); [MathWorks multisensor OOSM example](https://de.mathworks.com/help/fusion/ug/handle-out-of-sequence-measurements-in-multisensor-tracking-systems.html)
- The first general optimal solution with multiple OOSMs is called the "complete in-sequence information (CISI)" approach. — [Lund Univ. paper](https://lup.lub.lu.se/search/files/5955958/3450810.pdf)
- **Delay-tolerant particle filtering.** Backward-information processing costs about as much as re-running the filter from the delayed time. The proposed method cheaply estimates how informative a delayed measurement is and discards uninformative ones. — [ar5iv 1009.4409](https://ar5iv.arxiv.org/html/1009.4409)
- **PTAV, "Parallel Tracking and Verifying" (Fan & Ling, ICCV 2017).** A fast tracker and a slower, reliable verifier run on separate threads. The tracker keeps a buffer of recent states "so it can trace back when needed" after verifier feedback. This is the closest classical vision analogue of a slow, late corrector re-anchoring a fast tracker. — [arXiv 1708.00153](https://arxiv.org/pdf/1708.00153)

### Inferences
- **Our design follows OOSM practice.** Buffering track positions and associating a late VLM answer to the track nearest at capture time is the OOSM "retrodict, then associate" pattern applied to an attribute measurement.
- **One upgrade from the delay-tolerant PF idea.** Weight each vote by its *association ambiguity* at capture time: down-weight answers that fall between two tracks. That is a cheap informativeness test.
- **Where delay compounds bias.** OOSM theory assumes the delayed measurement's noise model is known. A 1-3 s delay makes a constant position bias worse when tracks were close at capture time, because the retrodicted association can be ambiguous.

### Gaps
- I found no source on OOSM *classification or identity* fusion with explicit retrodiction of identity beliefs. This includes labeled-RFS OOSM papers; a search on "labeled multi-Bernoulli out-of-sequence" might find one.

## Q5. Re-identification in MOT, and slow-fast or heavy-light tracking

### Takeaway
In MOT, appearance re-identification (ReID) is fused into association every frame (DeepSORT), which cuts ID switches substantially. "Slow corrects fast" architectures exist: PTAV in 2017, and VLM verifier/corrector agents in 2025-2026. None of the papers found models the corrector's reliability or gates its corrections on an online consistency estimate. They assume that the heavy model is right.

### Cited Findings
- **Wojke, Bewley, Paulus, "Simple Online and Realtime Tracking with a Deep Association Metric" (arXiv 1703.07402, Mar 2017; widely cited as ICIP 2017, but this pass did not confirm the venue).**
  - Adds an appearance metric to SORT's Kalman plus Hungarian IoU association, with nearest-neighbour queries in appearance space.
  - "Reduce[s] the number of identity switches by 45%" and tracks through longer occlusions.
  - SORT itself is ICIP 2016, pp. 3464-3468.
  — [arXiv 1703.07402](https://arxiv.org/pdf/1703.07402); [GitHub deep_SORT](https://github.com/nwojke/deep_SORT)
- **PTAV (Fan & Ling 2017).** A parallel fast tracker plus slow verifier with trace-back. — [arXiv 1708.00153](https://arxiv.org/pdf/1708.00153)
- **SFTrack (arXiv 2505.12903, 2025).** A slow-fast event-stream tracker: a high-precision slow tracker and a lightweight fast tracker joined by joint fine-tuning. It is not an asynchronous correction scheme. — [arXiv 2505.12903](https://arxiv.org/html/2505.12903v1)
- **"SOI is the Root of All Evil: Quantifying and Breaking Similar Object Interference in Single Object Tracking" (arXiv 2508.09524, 2025).**
  - Uses large VLMs as "external cognitive engines" plugged into arbitrary RGB trackers, with AUC gains up to 0.93.
  - Trackers "immediately re-drift once mask-based guidance is removed."
  — [arXiv 2508.09524](https://arxiv.org/html/2508.09524v2)
- **ReTrackVLM (Applied Sciences 15(4):1907, 2025).** VLM multimodal embeddings plus zero-shot ReID for MOT. — [MDPI](https://mdpi.com/2076-3417/15/4/1907)

### Inferences
- **The similar-object setting is our failure mode.** The SOI paper's setting (similar-object interference) is our decoy failure. Its finding that trackers re-drift once guidance is removed cuts the other way to our observation that guidance can *drag* a correct tracker. Neither side of the field quantifies the guidance source's own error rate.

### Gaps
- I found no MOT paper modelling a slow ReID or appearance model's *systematic* bias, or gating it online.

## Q6. VLMs and LLMs as late or slow sensors for target identity in robotics tracking

### Takeaway
2025-2026 work uses VLMs to verify and recover trackers, to suppress hallucinated tracks, or end to end as VLAs with "target memory". Hallucination handling is mostly by a validation step or a gated memory. I found no work that estimates the VLM's identity reliability online, or that discusses a systematically biased VLM dragging a correct fast tracker.

### Cited Findings
- **Bundele, Agrawal, Hosseinzadeh, Nguyen, Lensch, "When Trackers Fail: VLM-Guided Verification and Recovery for Robust Video Object Segmentation," arXiv 2610.15929, accepted NeurIPS 2026.**
  - A VLM verification agent decides whether SAM3 is still on target, and a correction agent recovers the target. The correction agent is trained on real SAM3 failures augmented with identity-switch and distractor perturbations.
  - Gains: +1.2 J&F on LVOS-v2 and +2.7 on SecVOS. It transfers to SAM2.1, SeC and Cutie.
  - The abstract gives no figures on VLM call frequency or latency, and no reliability gating.
  — [arXiv 2610.15929](https://arxiv.org/pdf/2610.15929); [NeurIPS 2026 poster](https://neurips.cc/virtual/2026/poster/155733)
- **Pätzold et al., "Leveraging Vision-Language Models for Open-Vocabulary Instance Segmentation and Tracking," arXiv 2503.16538, 2025.** Combines a VLM with open-vocabulary detection, segmentation and tracking. It includes "a validation process to suppress hallucinated object tracks" and is evaluated on two robot platforms. — [arXiv 2503.16538](https://arxiv.org/pdf/2503.16538)
- **VPTracker (arXiv 2512.22799).** Global MLLM-powered vision-language tracking to rediscover targets lost to occlusion, instead of local search. — [arXiv 2512.22799](https://arxiv.org/pdf/2512.22799v2)
- **TrackVLA (Wang et al., CoRL 2025, PMLR v305).**
  - A VLA with a shared LLM backbone: a language head for recognition and an anchor-based diffusion head for trajectory planning.
  - EVT-Bench, 1.7M samples with recognition difficulty levels.
  — [arXiv 2505.23189](https://arxiv.org/html/2505.23189v1); [PMLR](https://proceedings.mlr.press/v305/wang25f.html)
  - TrackVLA++ (arXiv 2510.07134, Oct 2025) adds a "Target Identification Memory" with a *gated update strategy* to preserve long-horizon target memory through occlusion. — [arXiv 2510.07134](https://arxiv.org/html/2510.07134v1)
- **LT-VLA (NeurIPS 2026 listing).** A Target Memory module for consistent target identification, plus an "Adaptive Execution" module adjusting actions "based on observation reliability". This comes from a snippet only. — [NeurIPS 2026 poster](https://neurips.cc/virtual/2026/poster/154031)
- **CST-WM (arXiv 2609.06302).** A real-world distractor test in which a similarly dressed second person crosses between robot and target. Following the distractor counts as failure. This also comes from a snippet only. — [arXiv 2609.06302](https://arxiv.org/pdf/2609.06302)
- **ZimaBlue (arXiv 2609.00188).** An asynchronous slow-fast dual system for robot action, where the slow stream updates less often. It is a conceptual "System 2 / System 1" parallel, not a tracker. — [arXiv 2609.00188](https://arxiv.org/pdf/2609.00188)

### Inferences
- **How our work differs.** The VLM-tracking literature treats the VLM as the authority, a verifier or corrector, and guards mainly against hallucinated *existence* (Pätzold's validation step) or forgetting (gated memory in TrackVLA++). Our contribution is different: we treat the VLM as a *possibly biased identity sensor* whose votes are reliability-weighted by an unsupervised consistency test, and we state that a decisive, consistent wrong answer is undetectable. That framing seems absent from the VLM-tracking papers found.

### Gaps
- I did not open the full texts of LT-VLA, CST-WM, VPTracker or "When Trackers Fail" for latency, call rate or error-gating details.

## Q7. Identifiability: a consistently biased sensor cannot be detected without a reference

### Takeaway
Two literatures state versions of our claim. In sensor registration, bias is only *relatively* observable: relative registration *assumes* a bias-free reference, and two sensors leave an unobservable ambiguity that three resolve. In unsupervised accuracy estimation, identifiability needs at least 3 independent sources *and* an assumed better-than-chance accuracy, because a consistently wrong source is a label-permuted copy of a consistently right one.

### Cited Findings
- **Relative registration ("grid-locking")** "aligns remote data to local data under the assumption that the local data are bias free and that all biases reside with the remote sensor." A 2019 two-step registration paper makes the same assumption about a bias-free global sensor. Two-step methods "can only obtain relative bias estimations." — [McMaster MacSphere](https://macsphere.mcmaster.ca/handle/11375/20028); [Cognitive Computation and Systems 2019 (DOAJ)](https://doaj.org/article/fd6a6cf973e44a8fb53efeb0bd945c97)
- **Targets of opportunity.** "For two fixed sensors there is an inherent ambiguity due to a certain rotation that does not affect the measurements, i.e., one can not have complete observability of the sensor biases... For three fixed sensors, the biases are completely observable." — [Bias estimation slides](https://www.slideshare.net/slideshow/fixed-sensors/49286348) (secondary/slide source; treat as indicative)
- **Bearing-only registration** needs "at least two sensor pairs in the surveillance region." — [arXiv 1603.03450](https://arxiv.org/pdf/1603.03450)
- **Platform motion makes biases observable.** For mobile radar, rotation "weakens the dependencies among [offset and angular biases] and make[s] the system observable." — [J. Navigation (Cambridge)](https://resolve.cambridge.org/core/services/aop-cambridge-core/content/view/9BB49AF1E99692691677D21125151759/S0373463313000799a.pdf/analysis-of-mobile-3-d-radar-error-registration-when-radar-sways-with-platform.pdf)
- **Platanios et al. 2014.** Exact estimation needs "at least three" independent, better-than-chance functions. The constraint e_i < 0.5 is added "to make our models identifiable." — [UAI 2014 PDF](https://www.auai.org/uai2014/proceedings/individuals/313.pdf)
- **Hallyburton & Pajic 2024.** Trust estimation accuracy is "subject to observability limitations." — [arXiv 2403.16956](https://arxiv.org/abs/2403.16956)

### Inferences
- **The direct analogue of the mirror test.** A known transformation of the input (mirror) acts like changing geometry (platform rotation): it decorrelates a view-dependent bias from the true signal, which makes *that kind* of bias observable. A bias that is invariant to the transform stays unobservable, just as a bias common to all sensors is unobservable in registration. This is the cleanest prior-art framing of the claim that a decisive, consistent and wrong sensor is undetectable without a reference.
- **Our setup in redundancy terms.** We have one identity sensor (the VLM), one kinematic source (the fast tracker, which carries no identity), and synthetic views (mirror). That is below the three-independent-source threshold, so some assumption, a prior that the VLM is better than chance, is unavoidable. That should be stated explicitly.

### Gaps
- I found no single canonical citation that states "a bias common to all sensors is unobservable without an absolute reference" verbatim. The registration sources state it implicitly, through relative-only estimates and the bias-free-reference assumption. Bar-Shalom/Willett/Tian (2011) or Fischer et al. on registration would likely be the canonical textbook cite, but neither was verified here.
- The "two sensors ambiguous / three observable" claim comes from a slide deck, not the underlying paper (likely Bar-Shalom/Lin et al.). It needs verifying before formal citation.
