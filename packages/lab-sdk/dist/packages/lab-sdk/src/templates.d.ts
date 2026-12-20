/** Valid, self-contained offline templates written by `initWorkcell`. */
import type { LabProtocol, LabSample, LabWorkcell } from "../../lab-contracts/src/index.js";
export interface SupervisedSample extends LabSample {
    readonly quantity: number;
    readonly unit: string;
}
export declare function workcellTemplate(): LabWorkcell;
export declare function protocolTemplate(): LabProtocol;
export declare const supervisedSampleTemplate: SupervisedSample;
export declare function shadowRequestTemplate(): {
    campaign_id: string;
    protocol: LabProtocol;
    workcell: LabWorkcell;
    seal: {
        scheme: string;
    };
};
export declare function supervisedRequestTemplate(): {
    campaign_id: string;
    approval_ref: string;
    protocol: LabProtocol;
    workcell: LabWorkcell;
    samples: SupervisedSample[];
    controls: {
        control_id: string;
        expected: string;
        observed: string;
        passed: boolean;
    }[];
    seal: {
        scheme: string;
    };
};
