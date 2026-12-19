type RequestHeaders = Pick<Headers, 'get'>;

/** The supported launcher supplies the actual, explicit listening port. Never
 * derive the trust anchor from Request.url, Host, or any forwarded header. */
export function isLocalRequest(headers: RequestHeaders, requireOrigin: boolean): boolean {
  const port = process.env.EREMITE_HTTP_PORT;
  if (!port || !/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535) return false;
  const host = headers.get('host');
  if (!host || !/^(127\.0\.0\.1|localhost)(?::[1-9]\d{0,4})?$/iu.test(host)) return false;
  if (Number(host.split(':')[1] || 80) !== Number(port)) return false;
  const authority = new URL(`http://${host}`);
  // Next adds these for direct connections. Accept consistent values only;
  // they can never expand the direct Host/protocol/port boundary.
  const forwardedHost = headers.get('x-forwarded-host');
  const forwardedProto = headers.get('x-forwarded-proto');
  const forwardedPort = headers.get('x-forwarded-port');
  if (headers.get('forwarded') !== null
    || (forwardedHost !== null && forwardedHost.toLowerCase() !== host.toLowerCase())
    || (forwardedProto !== null && forwardedProto !== 'http')
    || (forwardedPort !== null && forwardedPort !== port)) return false;
  const origin = headers.get('origin');
  if (origin === null) return !requireOrigin;
  // An Origin is a serialized origin, not an arbitrary URL with a path,
  // credentials, fragment, backslash, whitespace, or multiple values.
  return origin.toLowerCase() === authority.origin;
}
