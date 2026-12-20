export { buildPairingDeepLink, isPairingCode, normalizeServer, parsePairingDeepLink } from "./protocol.ts";
export type { PairingLink } from "./protocol.ts";
export { DEFAULT_DEVICE_NAME, DeviceNameError, MAX_DEVICE_NAME_LENGTH, normalizeDeviceName } from "./device-name.ts";
export { PairingQrView } from "./qr.ts";
export type { PairingQr, QrRenderer } from "./qr.ts";
export { scanAndRedeem, scanPairingCode } from "./scanner.ts";
export type { BarcodeScanner, PairingScanEvent, ScanInstrumentation } from "./scanner.ts";
export {
  PairingClient,
  createFetchTransport,
  silentPairingLogger,
} from "./client.ts";
export type {
  DeviceListOutcome,
  DeviceOutcome,
  FetchCredentials,
  PairedDevice,
  PairingFailure,
  PairingFailureReason,
  PairingHttpRequest,
  PairingHttpResponse,
  PairingLogger,
  PairingSession,
  PairingTransport,
  RedeemOutcome,
} from "./client.ts";
export { DeviceManager } from "./devices.ts";
export { MemorySecureStore, PairingSessionVault } from "./session.ts";
export type { SecureStore } from "./session.ts";
