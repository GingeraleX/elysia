import { describe, expect, it } from "bun:test";
import { validateErpEndpoint } from "./odoo-reader";
import { validateErpAddress } from "./endpoint";

it("validates resolved addresses before the native transport pins DNS", () => {
  for (const address of ["127.0.0.1", "172.18.0.4", "::1", "fd12::1", "2001:4860:4860::8888"])
    expect(validateErpAddress(address)).toBe(true);
  for (const address of [
    "odoo",
    "169.254.169.254",
    "0.0.0.0",
    "224.1.1.1",
    "::",
    "fe80::1",
    "ff02::1",
    "fd00:ec2::254",
    "fd20:ce::254",
    "::ffff:169.254.169.254",
  ])
    expect(validateErpAddress(address)).toBe(false);
});

describe("owner ERP endpoint validation", () => {
  for (const endpoint of [
    "https://demo.silkode.it",
    "http://localhost:8069",
    "http://odoo:8069/",
    "http://odoo-19:8069",
    "http://172.18.0.4:8069",
    "http://10.0.0.4",
    "http://192.168.1.2",
    "http://127.0.0.1:8069",
    "http://[::1]:8069",
    "http://[fd12::1]:8069",
  ]) {
    it(`allows explicit owner destination ${endpoint}`, () =>
      expect(validateErpEndpoint(endpoint)).toBe(true));
  }
  for (const endpoint of [
    "file:///etc/passwd",
    "ftp://odoo",
    "https://user:pass@odoo",
    "https://@odoo",
    "https://odoo?",
    "https://odoo#",
    "https://odoo?key=x",
    "https://odoo/path",
    "https://odoo/a/..",
    "https://odoo//",
    "https://odoo/%2e%2e",
    "https://odoo%2f.evil",
    "https://odoo\\@evil",
    " https://odoo",
    "https://odoo\r\nHost: evil",
    "http://169.254.169.254",
    "http://169.254.1.1",
    "http://0.0.0.0",
    "http://0.1.2.3",
    "http://224.1.1.1",
    "http://239.255.255.250",
    "http://255.255.255.255",
    "http://100.100.100.200",
    "http://168.63.129.16",
    "http://metadata.google.internal",
    "http://metadata.google.internal.",
    "http://instance-data.ec2.internal",
    "http://metadata",
    "http://2852039166",
    "http://0xa9fea9fe",
    "http://0251.0376.0251.0376",
    "http://[::]",
    "http://[fe80::1]",
    "http://[febf::1]",
    "http://[ff02::1]",
    "http://[fd00:ec2::254]",
    "http://[::ffff:169.254.169.254]",
    "http://[::ffff:a9fe:a9fe]",
    "http://[::ffff:0:0]",
    "http://[::169.254.169.254]",
  ]) {
    it(`blocks ambiguous or prohibited destination ${endpoint}`, () =>
      expect(validateErpEndpoint(endpoint)).toBe(false));
  }
});
