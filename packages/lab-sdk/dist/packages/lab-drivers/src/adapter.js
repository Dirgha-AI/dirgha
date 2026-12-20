/** Clean instrument adapter boundary layered on the frozen LabDriver contract. */
export function cloneDescriptors(descriptors) {
    return descriptors.map((descriptor) => ({
        name: descriptor.name,
        effect: descriptor.effect,
        risk: descriptor.risk,
        reversible: descriptor.reversible,
        ...(descriptor.parameters === undefined ? {} : { parameters: structuredClone(descriptor.parameters) }),
    }));
}
export function unavailableExecute(code, message) {
    return { status: "failed", observations: [], artifacts: [], error: { code, message } };
}
