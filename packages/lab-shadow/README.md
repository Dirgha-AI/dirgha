# Dirgha Lab shadow workcell

`ShadowWorkcell` runs the complete pre-actuation loop:

1. validate the protocol and workcell;
2. compile against declared instrument capabilities;
3. simulate the compiled protocol;
4. require healthy, calibrated instruments;
5. reserve instrument time;
6. seal a campaign evidence bundle;
7. release reservations.

It never calls `LabDriver.execute()`. Shadow mode is the default for the Opentrons adapter and is enforced independently by both the driver and the shadow runner.
