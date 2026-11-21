# Lag Lab in the real world: what it's called and who does it

## The short answer

Yes, what you built is a known idea, and the main part is the textbook-best version of it. In tracking, a reading that turns up after newer ones have already been used is called an **out-of-sequence measurement (OOSM)**. Your "rewind & replay" is what that field calls **reprocessing**. MathWorks ranks it the most accurate option and also the most expensive one ([MathWorks](https://www.mathworks.com/help/fusion/ug/introduciton-to-out-of-sequence-measurement-handling.html)). It works almost line for line like the most widely used open-source robot state estimator, ROS `robot_localization` ([docs](https://raw.githubusercontent.com/cra-ros-pkg/robot_localization/noetic-devel/doc/state_estimation_nodes.rst)). Games do the same thing and call it **rollback** (GGPO, the fighting-game library) or **server reconciliation** (Quake, Half-Life, Unreal). One naming trap: Valve's "lag compensation" is a lighter relative of this, not the same thing. Most of the fixes you added after live runs also have textbook names: validation gate, track seduction, M-of-N reset, doer/checker. Real systems differ from yours in two main ways. First, they replace hand-made rules with standard methods: PDA instead of a runner-up fallback, and an agreement test based on both sensors' uncertainty instead of a fixed threshold. Second, many big systems avoid replay altogether. They either run the whole filter on purpose about 200 ms in the past (PX4 drones) or keep past states inside the filter (Autoware cars).

## Lag Lab pieces and their real names

| Lag Lab piece | What the field calls it | Who uses it | How ours compares |
|---|---|---|---|
| Two detectors: fast local (30 Hz) plus accurate cloud GPU (~10 Hz, ~200 ms late) | "Dual-system" / System 1 + System 2; "cloud backbone + local decoder"; "cloud-edge collaborative" | Figure Helix (7B model at 7-9 Hz, 80M model at 200 Hz); Gemini Robotics (~250 ms end to end); CloudEdgeVLA | Same architecture, and our ~200 ms delay is realistic. Those systems hide lateness on the *command* side. We correct it on the *measurement* side. |
| Newest-arrival | No named technique. It's the do-nothing baseline | (none) | It is not the textbook "neglect" option either. Neglect *drops* a late reading; ours uses it as if it were current. |
| Entity interpolation | Entity / snapshot interpolation; playout or jitter buffer | Source engine (100 ms delay, extrapolates at most 250 ms); Glenn Fiedler (~3x the send interval); Smith & Christensen's "virtual delay" | Same idea. Valve's reference point is a delay of about 2 update intervals. |
| Dead reckoning | Dead reckoning (DIS "FPW": P0 + V0·dt); client-side prediction; Smith predictor; predictive display | DIS / IEEE 1278.1 military simulators; JPL's "phantom robot" | We only have the receiving half. DIS adds sender-side "only send when off by more than X", a heartbeat and timeout, and corrections that are "phased in". |
| Kalman filter applied at arrival time | The OOSM bug: ignoring the timestamp; dead reckoning "without time compensation" | Listed as the classic flaw in Fujimoto's DR slides | Ours is there to demonstrate the bug. FogROS2-LS's tracker drifted off course from just 50 ms of added delay because it had no staleness correction. |
| Rewind & replay | OOSM **reprocessing**; **rollback**; **server reconciliation** | ROS robot_localization (`smooth_lagged_data`); GGPO; Overwatch movement; Unreal saved moves; Quake/Half-Life | Textbook-optimal. Games replay exact inputs through a deterministic simulation. We replay noisy readings, and order-independence plays the role that determinism plays for them. |
| History window (1500 ms) | Rewind cap; OOSM history (`MaxNumOOSMSteps`); `history_length`; delay horizon | Source `sv_maxunlag` 1.0 s; GGPO 8 frames; PX4 200 ms default; Autoware ~1 s; MathWorks suggests 3-4 steps | Longer than all of these. That's fine on compute, but MathWorks notes a reading helps less the older it is. |
| Chi-square 9.21 gate | Validation gate; Mahalanobis / NIS gating | DeepSORT 5.99 (95%); Autoware 46.1-49.5 (1e-10); PX4 5 standard deviations; Stone Soup 3 standard deviations | 9.21 is exactly the 99% value for a 2-D reading, the same row as Autoware's table. That is looser than DeepSORT but much tighter than what Autoware actually ships. |
| GPU wins after 3 rejections in a row | Consecutive-miss reset (M-of-N track logic); reset on fusion timeout; "drift correction" against a fixed anchor | MathWorks trackerGNN (confirm 2-of-3, delete 5-of-5); radar (typically 3-of-5); PX4 GPS reset; template-update "T1 anchor"; TLD | Ours is M = N = 3, counted rather than timed. The textbook softer step before a full reset is to inflate the filter's uncertainty so the gate reopens. |
| Speed limit (6 m/s, teleports don't count) | Kinematic / velocity gating; teleport detection | Radar track initiation (min/max speed ring gate); Source's 64-unit teleport distance; Bernier's interpolation teleport flag | We also cap the filter's velocity, which goes a step past the usual gate-only use. Source refuses to rewind across a teleport. Trackers handle teleports by deleting the track and starting a new one. |
| Runner-up detections as fallback only (nearest-neighbour-first backfired) | The failure is **track seduction**; the standard fix is the **PDA filter** | Stone Soup (UK Dstl tracking library); Pulford's survey; PDAF in Jindalee radar and the NRL Tracker Component Library | Our rule is a hand-made stand-in for PDA. |
| Local vs GPU cross-check, 300 ms mute, capped re-entry gate | 2-of-2 comparison in a **doer/checker** design; track-to-track association test; innovation-based fault detection (FDI) | Koopman's CMU redundancy lecture; Bar-Shalom's 1995 test; GNSS integrity monitoring (KF-RAIM); Unreal ShooterGame (client claims a hit, server verifies) | This can only say *which* sensor is wrong because we declare the GPU trustworthy. A GPU false positive gets through. The textbook test weighs both sides' uncertainty instead of using a fixed threshold. |

## Games

- **Valve's lag compensation is a lookup, not a replay.** When a shot arrives late, the server works out when it was fired (server time minus latency minus the client's interpolation delay). It moves the other players' hitboxes back to that moment, runs one ray test, then moves them straight back. Nothing is re-simulated. Being "shot around a corner" is a deliberate trade in the shooter's favour ([Bernier 2001](https://developer.valvesoftware.com/wiki/Latency_Compensating_Methods_in_Client/Server_In-game_Protocol_Design_and_Optimization), [Source networking](https://developer.valvesoftware.com/wiki/Source_Multiplayer_Networking); both read via 2023 Wayback snapshots). VALORANT does the same and also rewinds animation poses ([Riot 2020](https://playvalorant.com/en-us/news/dev/the-state-of-hit-registration/)).
- **Rollback (GGPO) is your rewind & replay.** It saves every frame's state. When a guessed remote input turns out wrong, it loads the first wrong frame and re-runs up to now without drawing. It only works because the game is fully deterministic. Past 8 unconfirmed frames it stops the game rather than keep guessing ([sync.h](https://github.com/pond3r/ggpo/blob/master/src/lib/ggpo/sync.h), [developer guide](https://github.com/pond3r/ggpo/blob/master/doc/DeveloperGuide.md)).
- **Reconciliation smooths and ignores small errors.** The client snaps to the server's state and re-applies its unacknowledged inputs. Source then blends the correction in over `cl_smoothtime` instead of jumping ([Gambetta](https://www.gabrielgambetta.com/client-side-prediction-server-reconciliation.html)). Unreal only corrects when the error is above a tolerance, a dead-band ([Unreal docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/understanding-networked-movement-in-the-character-movement-component-for-unreal-engine)). Lag Lab has neither.
- **Everyone caps how far back they go and checks timestamps.** Source caps rewind at 1.0 s. It also ignores a client's claimed fire time if that claim is more than 200 ms away from the server's own latency-based estimate ([player_lagcompensation.cpp](https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/server/player_lagcompensation.cpp)). Overwatch reportedly stops predicting hits on the client above about 220 ms ping, right at our GPU's lag. That number comes from two secondary write-ups of the GDC talk, not the talk itself ([Sohu](https://www.sohu.com/a/148848770_466876), [Edgegap](https://edgegap.com/blog/game-backend-deep-dive-overwatch-2016-netcode-architecture-rollback)).
- **Constant-velocity prediction breaks at collisions.** Fiedler warns that extrapolation fails once objects hit something ([Gaffer on Games](https://gafferongames.com/post/snapshot_interpolation/)). A bouncing or struck ball is that case, so our constant-velocity filters will lag right after a bounce however good the timing is.
- **A game's "authority" is ground truth; ours is not.** Games can let the server win instantly ([Overwatch dev update](https://www.pcgamesn.com/overwatch/cute-stickers-and-little-cups-help-explain-the-overwatch-netcode)). Our GPU is just a better sensor that can still be wrong, which is why we needed persistence and fallbacks that no game needs.

## Robotics state estimation

- **There are three textbook options for a late reading.** You can neglect it (drop it), reprocess (rewind and replay, which is ours), or retrodict (jump the filter back once to the reading's time and correct the present in one step). In MathWorks' example the leftover uncertainty was 0.3976 when the reading was dropped, 0.3046 with reprocessing and 0.3109 with retrodiction. So retrodiction is about 2% worse but much cheaper ([MathWorks retrodiction](https://www.mathworks.com/help/fusion/ug/handle-out-of-sequence-measurements-with-filter-retrodiction.html)). At our scale (a 4-number state), replay is cheap enough.
- **ROS robot_localization ships our approach.** A lagged reading makes the filter "revert to the last state prior to the lagged measurement, then process all measurements until the current time". `history_length` must cover the lag ([ros_filter.cpp](https://raw.githubusercontent.com/cra-ros-pkg/robot_localization/noetic-devel/src/ros_filter.cpp)).
- **PX4 drones avoid replay by living in the past.** The EKF deliberately runs on a "delayed fusion time horizon", 200 ms by default, so every sensor's data arrives in order. A cheap output predictor then carries the result up to now ([PX4 EKF tuning](https://docs.px4.io/main/en/advanced_config/tuning_the_ecl_ekf.html), [output_predictor.h](https://github.com/PX4/PX4-Autopilot/blob/main/src/modules/ekf2/EKF/output_predictor/output_predictor.h)). ETH's Holistic Fusion (2025) uses the same split on legged robots and excavators ([arXiv](https://arxiv.org/html/2504.06479v1)).
- **Autoware cars keep past states inside the filter.** Its EKF stores the last 50 poses (about 1 s at 50 Hz) inside the state itself, so a late pose is one ordinary Kalman update with no replay. It gates with the same chi-square table we use, but ships the 1e-10 row (46.1 / 49.5) because "the accuracy of covariance estimation itself is not very good". It also spreads a low-rate reading over 5 steps ("smooth update") ([README](https://github.com/autowarefoundation/autoware_core/blob/main/localization/autoware_ekf_localizer/README.md)).
- **Fixed-lag smoothers are the general form.** GTSAM and ROS `fuse` keep every state in a sliding window as a graph. A late reading is attached at its own timestamp, and states older than the window are folded away ([GTSAM](https://borglab.github.io/gtsam/batchfixedlagsmoother), [fuse](https://docs.ros.org/en/iron/p/fuse_doc/getting_started.html)).
- **Real systems don't fully trust timestamps.** VINS-Mono estimates the camera's clock offset online. Without that, it only tolerates about 6 ms of timestamp error ([arXiv 1808.00692](https://ar5iv.arxiv.org/html/1808.00692)). If the GPU's capture stamps are off (exposure, buffering, or two clocks that disagree), rewind & replay rewinds to the wrong moment.

## Robot AI latency

- **Robot AI fixes lateness on the output side.** ACT chunking plans about 2 s of actions at once ([ACT](https://arxiv.org/abs/2304.13705)). LeRobot's async inference keeps an action queue and asks for the next chunk early ([HF blog](https://huggingface.co/blog/async-robot-inference)). The robot-AI researcher found no system that rewinds and replays *measurements* the way Lag Lab does. That makes Lag Lab the estimator-side counterpart to these methods, not a toy version of them.
- **Real-Time Chunking (Physical Intelligence) is the closest idea.** It counts how many actions will already have run by the time the answer arrives, freezes those, and only makes the future consistent. Its performance held up with more than 300 ms of delay, while synchronous inference fell off roughly linearly ([RTC](https://arxiv.org/html/2506.07339v2)).
- **Averaging stale and fresh predictions is a known failure.** pi0 dropped temporal ensembling because it hurt performance ([pi0](https://arxiv.org/html/2410.24164)). In PI's RTC tests it caused oscillations bad enough to trigger the robot's protective stop. This matches your finding that blending a drifted belief with new evidence backfires.
- **Our ~200 ms is realistic.** Gemini Robotics: about 250 ms end to end, cloud backbone plus local decoder ([arXiv](https://arxiv.org/html/2503.20020)). pi0: 73 ms onboard, 86 ms off-board. OpenVLA: about 6 Hz on a 4090 ([arXiv](https://arxiv.org/html/2406.09246)). RT-2: 1-3 Hz from a cloud TPU service ([arXiv](https://arxiv.org/html/2307.15818)).
- **Systems work treats latency as something to route around.** FogROS2-LS watches each request's round trip against a latency bound and switches to a backup server when the bound is missed. In its test, 50 ms of added delay alone made a tracking robot drift off its path ([FogROS2-LS](https://autolab.berkeley.edu/assets/publications/media/2024-05-FogROS2-LS.pdf)). Lag Lab has no watchdog that notices "the GPU is late" and falls back to local-only.
- **Closest prior work: internet ball catching.** Smith & Christensen (IROS 2009) did teleoperated ball catching over a ~63 ms one-way link. They made random delay constant with a fixed "virtual delay" and predicted the operator's hand motion ahead ([PDF](https://www.csc.kth.se/~ccs/Publications/iros09a.pdf)).

## The failures we hit

- **Our gate is standard, and it adapts on its own.** Squared Mahalanobis distance follows a chi-square distribution, and 9.21 is the 99% value for 2-D readings ([NIST table](https://www.itl.nist.gov/div898/handbook/eda/section3/eda3674.htm)). Because the gate is built from the filter's own uncertainty, it widens after a gap and tightens when the filter is confident. One caveat comes from a 2025 preprint (not peer reviewed): after gating, the consistency stats (NIS) look better than they really are, so don't use post-gate NIS plots as proof the filter is consistent ([arXiv 2512.18508](https://arxiv.org/abs/2512.18508)).
- **Gate width: the two researchers point in different directions.** The robotics researcher suggests our 1% gate may be *too tight*, since Autoware ships 1e-10. That may be part of why the persistence reset was needed. The failures researcher notes it is *looser* than DeepSORT's 95% ([kalman_filter.py](https://raw.githubusercontent.com/nwojke/deep_sort/master/deep_sort/kalman_filter.py)). Both are true: 9.21 sits between the two. Autoware's stated reason for going loose is that the filter's uncertainty estimates aren't accurate.
- **"Nearest neighbour confirmed the drifted filter's belief" is called track seduction.** It is "a common feature of greedy methods of association such as the nearest neighbour algorithm" ([Stone Soup](https://stonesoup.readthedocs.io/en/latest/auto_tutorials/05_DataAssociation-Clutter.html)). The standard fix is **PDA**. It gives every box inside the gate a probability of being the ball, adds a "none of them" option, and blends the updates, so one wrong box can't drag the estimate away ([Stone Soup PDA](https://stonesoup.readthedocs.io/en/latest/auto_tutorials/07_PDATutorial.html), [Wikipedia](https://en.wikipedia.org/wiki/Probabilistic_data_association_filter)). The older version of this feedback loop is "the template update problem". The published fix is to keep a fixed anchor that doesn't depend on the tracker's current estimate, which is the role our GPU plays ([Matthews et al. 2003](https://bmva-archive.org.uk/bmvc/2003/papers/143/paper143.pdf)).
- **"3 rejections then reset" is M-of-N track logic.** MathWorks trackerGNN defaults to confirm 2-of-3 and delete 5-of-5 ([docs](https://www.mathworks.com/help/fusion/ref/trackergnn-system-object.html)). Pulford's survey lists gentler fixes to try before a hard reset: raise the process noise or the state uncertainty ([arXiv 1503.07828](https://arxiv.org/abs/1503.07828)).
- **Two sensors can detect a disagreement but can't say who is wrong.** "Need 2 components to detect a failure PLUS more components to operate after failure." Our cross-check is a doer/checker design: the fast local detector is the doer and the trusted GPU is the checker. A Grounding DINO false positive is therefore not caught. That would need a third source or a check over time ([Koopman](https://users.ece.cmu.edu/~koopman/lectures/ece642/33_RedundancyManagement.pdf)). Per-reading tests also miss slow drift ("ramp faults"), which the filter absorbs into its own estimate ([Tanil et al.](https://www.aoe.vt.edu/content/dam/aoe_vt_edu/people/faculty/joerger/publications/tanil-gnss18-0154.pdf)).
- **Search should escalate.** ORB-SLAM searches near its prediction first, widens the search if too few matches are found, and relocalises globally if tracking is lost ([arXiv 1502.00956](https://ar5iv.labs.arxiv.org/html/1502.00956)). With that ladder, the tracker's own guess never alone decides where the detector is allowed to look.

## What this means for Lag Lab

1. **How to describe it honestly.** Something like: "Out-of-sequence measurement handling by reprocessing (the same rollback fighting games use) on a constant-velocity Kalman filter. The 'KF at arrival time' estimator shows the classic OOSM bug." Don't call it Valve-style lag compensation. Say plainly that the GPU is *assumed* trustworthy (doer/checker), so GPU false positives aren't caught.
2. **Upgrade 1: PDA instead of the runner-up fallback.** Treat the GPU's top box, its runner-ups and a "missed" option as weighted hypotheses, using the detector's confidence scores in the weights. This is the field's standard answer to track seduction.
3. **Upgrade 2: a sixth estimator, PX4-style "delayed horizon + output predictor".** Run the filter a fixed ~200 ms in the past so readings always arrive in order, and predict cheaply to now. It is how drones do it, and it sits naturally beside rewind & replay. A fixed-lag smoother (GTSAM or `fuse`) is the more general, heavier option.
4. **Cheap guards to try before adding more rules:**
   - Try a looser gate or better-tuned noise, as Autoware does.
   - Inflate the filter's uncertainty before a hard reset.
   - Smooth corrections instead of jumping.
   - Sanity-check GPU capture timestamps against the measured round trip, as Source does with its 200 ms check.
   - Add a "GPU is late, go local-only" watchdog.
   - Expect lag after bounces whatever you do with timing.
5. **Read next:**
   - The two MathWorks OOSM pages.
   - The robot_localization docs.
   - The PX4 EKF tuning guide.
   - Gambetta's reconciliation article.
   - The Stone Soup PDA tutorial.
   - Smith & Christensen 2009.

**Sourcing gaps:** the Overwatch numbers come from secondary write-ups. The full texts of Bar-Shalom's retrodiction papers, the 2009 PDAF tutorial and the Kalibr paper weren't read, only reviews and records of them. The Valve wiki pages were read through Wayback snapshots.

## Sources

- https://developer.valvesoftware.com/wiki/Latency_Compensating_Methods_in_Client/Server_In-game_Protocol_Design_and_Optimization (via Wayback)
- https://developer.valvesoftware.com/wiki/Source_Multiplayer_Networking (via Wayback)
- https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/server/player_lagcompensation.cpp
- https://www.gabrielgambetta.com/client-side-prediction-server-reconciliation.html
- https://www.gabrielgambetta.com/entity-interpolation.html
- https://gafferongames.com/post/snapshot_interpolation/
- https://www.sohu.com/a/148848770_466876
- https://edgegap.com/blog/game-backend-deep-dive-overwatch-2016-netcode-architecture-rollback
- https://www.pcgamesn.com/overwatch/cute-stickers-and-little-cups-help-explain-the-overwatch-netcode
- https://playvalorant.com/en-us/news/dev/the-state-of-hit-registration/
- https://dev.epicgames.com/documentation/en-us/unreal-engine/understanding-networked-movement-in-the-character-movement-component-for-unreal-engine
- https://dev.epicgames.com/documentation/en-us/unreal-engine/shooter-game?application_version=4.27
- https://github.com/pond3r/ggpo/blob/master/src/lib/ggpo/sync.h
- https://github.com/pond3r/ggpo/blob/master/doc/DeveloperGuide.md
- https://sigsim.acm.org/conf/mskr/Courseware/Fujimoto/Slides/FujimotoSlides-19-DeadReckoning.pdf
- https://open-dis.github.io/dis-tutorial/documents/DeadReckoning_Ryan.pdf
- https://www.mathworks.com/help/fusion/ug/introduciton-to-out-of-sequence-measurement-handling.html
- https://www.mathworks.com/help/fusion/ug/handle-out-of-sequence-measurements-with-filter-retrodiction.html
- https://raw.githubusercontent.com/cra-ros-pkg/robot_localization/noetic-devel/doc/state_estimation_nodes.rst
- https://raw.githubusercontent.com/cra-ros-pkg/robot_localization/noetic-devel/src/ros_filter.cpp
- https://docs.px4.io/main/en/advanced_config/tuning_the_ecl_ekf.html
- https://github.com/PX4/PX4-Autopilot/blob/main/src/modules/ekf2/EKF/output_predictor/output_predictor.h
- https://github.com/autowarefoundation/autoware_core/blob/main/localization/autoware_ekf_localizer/README.md
- https://borglab.github.io/gtsam/batchfixedlagsmoother
- https://docs.ros.org/en/iron/p/fuse_doc/getting_started.html
- https://arxiv.org/html/2504.06479v1
- https://ar5iv.arxiv.org/html/1808.00692
- https://arxiv.org/abs/2304.13705
- https://huggingface.co/blog/async-robot-inference
- https://arxiv.org/html/2506.07339v2
- https://arxiv.org/html/2410.24164
- https://www.figure.ai/news/helix
- https://arxiv.org/html/2503.20020
- https://arxiv.org/html/2406.09246
- https://arxiv.org/html/2307.15818
- https://arxiv.org/abs/2608.00569
- https://autolab.berkeley.edu/assets/publications/media/2024-05-FogROS2-LS.pdf
- https://www.csc.kth.se/~ccs/Publications/iros09a.pdf
- https://ntrs.nasa.gov/citations/19910050529
- https://www.itl.nist.gov/div898/handbook/eda/section3/eda3674.htm
- https://raw.githubusercontent.com/nwojke/deep_sort/master/deep_sort/kalman_filter.py
- https://arxiv.org/abs/2512.18508
- https://stonesoup.readthedocs.io/en/latest/auto_tutorials/05_DataAssociation-Clutter.html
- https://stonesoup.readthedocs.io/en/latest/auto_tutorials/07_PDATutorial.html
- https://en.wikipedia.org/wiki/Probabilistic_data_association_filter
- https://en.wikipedia.org/wiki/Radar_tracker
- https://arxiv.org/abs/1503.07828
- https://www.mathworks.com/help/fusion/ref/trackergnn-system-object.html
- https://users.ece.cmu.edu/~koopman/lectures/ece642/33_RedundancyManagement.pdf
- https://users.metu.edu.tr/home405/umut/wwwhome/ee793/files/METULecture7.pdf
- https://www.aoe.vt.edu/content/dam/aoe_vt_edu/people/faculty/joerger/publications/tanil-gnss18-0154.pdf
- https://www.techscience.com/cmc/v72n3/47530/html
- https://bmva-archive.org.uk/bmvc/2003/papers/143/paper143.pdf
- https://bmva-archive.org.uk/theses/2011/2011-kalal.html
- https://ar5iv.labs.arxiv.org/html/1502.00956