/**
 * Trusted-device names: the label shown at pairing time and in the device list.
 * Collapsed whitespace, one length bound, no control characters.
 */

export const MAX_DEVICE_NAME_LENGTH = 60;
export const DEFAULT_DEVICE_NAME = "Mobile device";

export class DeviceNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceNameError";
  }
}

export function normalizeDeviceName(raw: string | undefined, fallback = DEFAULT_DEVICE_NAME): string {
  const collapsed = (raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = collapsed || fallback;
  if (!name) throw new DeviceNameError("A device name is required");
  if (name.length > MAX_DEVICE_NAME_LENGTH) {
    throw new DeviceNameError(`Device name must be ${MAX_DEVICE_NAME_LENGTH} characters or fewer`);
  }
  return name;
}
