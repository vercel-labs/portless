/** A proxy the SDK could not find or start. */
export class PortlessProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortlessProxyError";
  }
}
