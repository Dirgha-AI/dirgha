# Dirgha Lab supervised assay execution

`SupervisedWorkcell` executes an approved compiled protocol against registered `LabDriver` instances:

- requires a non-empty `approval_ref`;
- compiles and simulates before execution;
- requires healthy, calibrated instruments;
- reserves samples and instrument time;
- refuses physical actions unless the driver is in supervised mode;
- records every action and observation in campaign evidence;
- aggregates plate-reader observations into a thermostability assay result;
- seals and verifies the campaign bundle;
- releases inventory and scheduler reservations in all outcomes.

The bundled drivers are deterministic simulators. No hardware or network is contacted.
