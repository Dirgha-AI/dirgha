/** Built-in deterministic campaign instrument. */
import type { CampaignObjective, ExperimentProposal, ExperimentResult } from "../../lab-contracts/src/index.js";
/** Sum of squared parameters, negated when the objective is maximized. */
export declare function quadraticInstrument(objective: CampaignObjective): (proposal: ExperimentProposal) => ExperimentResult;
