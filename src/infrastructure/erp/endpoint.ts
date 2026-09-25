import { isIP } from "node:net";

function allowedV4(host: string): boolean {
  const octets = host.split(".").map(Number);
  const [a, b] = octets;
  return (
    octets.length === 4 &&
    octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    a !== 0 &&
    a !== undefined &&
    a < 224 &&
    !(a === 169 && b === 254) &&
    host !== "100.100.100.200" &&
    host !== "168.63.129.16"
  );
}

function allowedV6(host: string): boolean {
  // URL has already canonicalized mapped dotted quads to hexadecimal.
  if (host.startsWith("::ffff:")) {
    const words = host.slice(7).split(":");
    const [highWord, lowWord] = words;
    if (words.length !== 2 || highWord === undefined || lowWord === undefined) return false;
    const high = Number.parseInt(highWord, 16),
      low = Number.parseInt(lowWord, 16);
    return allowedV4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (host === "::1") return true;
  if (host === "fd00:ec2::254" || host === "fd20:ce::254") return false;
  const [firstWord] = host.split(":");
  if (firstWord === undefined) return false;
  const first = Number.parseInt(firstWord, 16);
  // Only global unicast and owner-configured ULA avoid the special address ranges.
  return (
    (first >= 0x2000 && first <= 0x3fff && first !== 0x2002) || (first >= 0xfc00 && first <= 0xfdff)
  );
}

export function validateErpHost(host: string): boolean {
  return (
    typeof host === "string" &&
    host.length <= 253 &&
    host.length > 0 &&
    host
      .split(".")
      .every(
        (label) => label.length <= 63 && /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label),
      )
  );
}

// DNS results must satisfy the literal endpoint policy before pinning.
export function validateErpAddress(address: string): boolean {
  if (isIP(address) === 4) return allowedV4(address);
  if (isIP(address) !== 6) return false;
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  return allowedV6(canonical);
}

// Private Docker networks and loopback are intentional owner-configured destinations.
export function validateErpEndpoint(endpoint: string): boolean {
  if (
    typeof endpoint !== "string" ||
    endpoint.length > 2048 ||
    !/^https?:\/\/[^/?#\\\s%@]+\/?$/.test(endpoint)
  )
    return false;
  try {
    const url = new URL(endpoint);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      url.port === "0"
    )
      return false;
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (isIP(host) === 4) return allowedV4(host);
    if (isIP(host) === 6) return allowedV6(host);
    if (!validateErpHost(host)) return false;
    return !/(^|\.)(?:metadata|metadata\.google(?:\.internal)?|metadata\.azure\.internal|instance-data(?:\.ec2\.internal)?)$/.test(
      host,
    );
  } catch {
    return false;
  }
}
