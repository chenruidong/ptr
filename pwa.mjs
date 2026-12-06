/**
 * Shared zero-dependency helpers for slides-remote relays (Node.js & Cloudflare Worker):
 * - Pure-JS SHA-256 and deterministic persistent-key credential derivation
 * - iOS Home Screen PWA manifest, PNG icon, service worker, and mobile controller HTML shell
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

function sha256Bytes(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new TextEncoder().encode(String(inputBytes ?? ''));
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 9) + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

export function sha256Hex(str) {
  return bytesToHex(sha256Bytes(new TextEncoder().encode(String(str ?? ''))));
}

export function hmacSha256Hex(keyStr, msgStr) {
  const enc = new TextEncoder();
  let keyBytes = enc.encode(String(keyStr ?? ''));
  if (keyBytes.length > 64) keyBytes = sha256Bytes(keyBytes);
  const blockKey = new Uint8Array(64);
  blockKey.set(keyBytes);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    ipad[i] = blockKey[i] ^ 0x36;
    opad[i] = blockKey[i] ^ 0x5c;
  }
  const msgBytes = enc.encode(String(msgStr ?? ''));
  const inner = new Uint8Array(64 + msgBytes.length);
  inner.set(ipad);
  inner.set(msgBytes, 64);
  const innerHash = sha256Bytes(inner);
  const outer = new Uint8Array(64 + 32);
  outer.set(opad);
  outer.set(innerHash, 64);
  return bytesToHex(sha256Bytes(outer));
}

export function timingSafeEqualStr(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Derive deterministic WebSocket room + token credentials from a persistent presenter key.
 * Keeping the raw key out of exported deck HTML prevents leaking the master secret.
 * `apiToken` and `hmacSecret` are used only by the phone remote and relay server.
 */
export function deriveKeyCredentials(presenterKey) {
  const key = String(presenterKey ?? '').trim();
  if (key.length < 8) return null;
  return {
    room: 'pk_' + sha256Hex('slides-remote:room:v1:' + key).slice(0, 24),
    token: sha256Hex('slides-remote:token:v1:' + key).slice(0, 32),
    apiToken: sha256Hex('slides-remote:api:v1:' + key).slice(0, 48),
    hmacSecret: sha256Hex('slides-remote:hmac:v1:' + key),
    persistent: true
  };
}

export function signAudienceJoinToken(presenterKey, room, expSec) {
  const creds = deriveKeyCredentials(presenterKey);
  if (!creds) return '';
  return hmacSha256Hex(creds.hmacSecret, `aud-join:v1:${room}:${expSec}`).slice(0, 32);
}

export function signAudienceDeckToken(presenterKey, room, expSec) {
  const creds = deriveKeyCredentials(presenterKey);
  if (!creds) return '';
  return hmacSha256Hex(creds.hmacSecret, `aud-deck:v1:${room}:${expSec}`).slice(0, 32);
}

export function signPodiumDeckToken(presenterKey, podId, expSec) {
  const creds = deriveKeyCredentials(presenterKey);
  if (!creds) return '';
  return hmacSha256Hex(creds.hmacSecret, `pod-deck:v1:${podId}:${expSec}`).slice(0, 32);
}

export function verifyAudienceToken(presenterKey, { room, token, exp, role, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!room || !/^aud_[a-f0-9]{8,24}$/.test(room)) return { ok: false, reason: 'invalid_room' };
  const expNum = Number(exp);
  if (!Number.isSafeInteger(expNum) || expNum <= nowSec) return { ok: false, reason: 'expired' };
  const expected = role === 'deck'
    ? signAudienceDeckToken(presenterKey, room, expNum)
    : signAudienceJoinToken(presenterKey, room, expNum);
  if (!expected || !timingSafeEqualStr(token, expected)) return { ok: false, reason: 'invalid_token' };
  return { ok: true, exp: expNum };
}

export function verifyPodiumToken(presenterKey, { podId, token, exp, role, nowSec = Math.floor(Date.now() / 1000) }) {
  if (role !== 'deck') return { ok: false, reason: 'invalid_role' };
  if (!podId || !/^pod_[a-f0-9]{8,24}$/.test(podId)) return { ok: false, reason: 'invalid_podium' };
  const expNum = Number(exp);
  if (!Number.isSafeInteger(expNum) || expNum <= nowSec) return { ok: false, reason: 'expired' };
  const expected = signPodiumDeckToken(presenterKey, podId, expNum);
  if (!expected || !timingSafeEqualStr(token, expected)) return { ok: false, reason: 'invalid_token' };
  return { ok: true, exp: expNum };
}

export function verifyApiBearer(presenterKey, authHeader) {
  const creds = deriveKeyCredentials(presenterKey);
  if (!creds || typeof authHeader !== 'string') return false;
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!m) return false;
  return timingSafeEqualStr(m[1], creds.apiToken);
}

export function encodeLivePayload(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeLivePayload(str) {
  try {
    const raw = String(str ?? '').trim().replace(/-/g, '+').replace(/_/g, '/');
    const pad = raw.length % 4 ? '='.repeat(4 - (raw.length % 4)) : '';
    const bin = atob(raw + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
  } catch {
    return null;
  }
}

// 192x192 PNG app icon (dark slate touchpad + glowing red laser dot + nav buttons)
const ICON_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAYdklEQVR42u2dSZAcR9mGucOPxpq1p6dn3/dFy4w0iyVZGu2WtVgyGtmyLFveAgwc4MASbAYTgYnAwBEIgvUE3ICAAM4YIgjOBNwITto3y5B/vlWZ3VlVWdU105XZS36HL9rdXd2dGj9P5pdLZX7gg4/1smj0BWN7ND60vT9FDASjWReDqeL/mof8aEmK4RQx4kdrfHy4dTRFjLEPt5WL8bKxrX0iZUwmRwdiqmw0dUzHR07GTIqYjY9OPx7rnEsR8/rIh2OhbGzP74hGVzh2BuIDBD/B7yr8GgEIfoLfHfhDAhD8BL9b8CsCEPwEv3vwCwEIfoLfTfijAhD8BL9D8G/v2qUIQPAT/I7BXxKA4Cf4HYTfF4DgJ/gdhV8rAMFP8LsC//ZCSACCn+B3Cf6AAAQ/we8a/EUBCH6C30X4PQEIfoLfVfhTCkDwE/yNCX9zYXc5AQh+gr9x4S8jAMFP8Dc2/AkCEPwEf+PDHyMAwU/wuwG/RgCCn+B3B/6QAAQ/we8W/IoABD/B7x78QgCCn+B3E/6oAAQ/we8Q/M2FRUUAgp/gdwz+kgAEP8HvIPy+AAQ/we8o/DECEPwEvxvwN3dHBKgN+BffeJeiQaOW4A8JUF34CQ4XZagu/IoA1YOfQKCoFvxCgNqDf1v7uNHIDS0b/w0qiz7SSWAH/tQC2ICfoHOvLHoJ7MHf3L1UXoBGg58EqK2yRCWwB39ZAWx0eAk6KotWAAvwJwrQqPATdLVZloAEluCPFcDkOD8JQGXZrACm4NcKYHOSi6CjspQTwCT8EQFcgJ+gq92yhCUwDX9AABtre0gAKktaAWzAXxTA1sI2EiD7sjRVEPUtQOXwewLYXNVJAmRTFh3Mj20i4mSoHwGygb8kgKUlzSRAZWWJA357RzCaNRG+RidEZ10IkB38Ld17uAAW1/OTAFsrSxL0EvCWjolItGpeQ4SlkN8JAeLSo9oQIFv4ywiQ/c0sJMDmyhIGPwh9CXJEmxLtuWio77eG5JAydPGyhFuF2hEge/hbemIFMHMnFwmQviwq/Cr4YegBd4eIXIqQ10opVBkKw8uBVqHJsgjxApiBP0YAc7cxkgDly6Kr9VXwVegl1J088jy6OhGTXhSU6CqGf12niFxIhh4ugNoi2G4N9AKYg18jgNl7eEmA5LKEa/0k8EvQ+5B38+gR0asJ+V53QIygCH1cgDalRWjWtAZ2BTALf0gA8zewkwDxZUmCXwVfhV7C3pefZP08BkQMakK+h+twvZRCthD43gEugGwRqiFBUADz8CsC2Nm9gQTQlyUOflnryxq/S6npJfSAeyg/xYa7ptgIj1ElxkLP8T6uw/WDigyyZRgaWS62CGofAR1uGxLECmAIfiGAva1LSIBoyKHHEvyllEet9QsK+LKWH1ZAH+cxUZhikzymvJhWwn8d748rYuDzsnXA946OrHi/I/sJHZYl0ApgEP6UAmS3bw8JEB3p6RRDjzr4O0XHtlukOv0h8AEzwJ7mkM/wmO2eZnM85kUsKP+N1/E+rsP1+Nx4ISjCxOiK9zvdIi0qSpCzI0FEAMPwt/TsLSdAtptWkQBRAfJDy8W0Jwp/sNZXwUetDpjnBOg7eqbZLh67e2bYoibw+i4euG5BCDEjWocJIcIMF2BASYtsSxAQwAL8ZQTIfsc2EiAIPyDC5JOa8+vgR+08IlKXSQX8Hd3THtQAfE/vDFvmscJjFdE3w9b6Zr3HVfE63sd1i1IGRQR87/zYivc7sn8gO8nRdCjYMbYjQPbwJwhgZrtCEiA63AkB4uDvV+D3a30/jVkQ4C/1+FAD8Mc57Pt5HODxRP8sO6gEnh/o99/HdatChqWQCLu4AEiLRkRHuV/XEiijQ1m3AvECmIE/RgBze3WSAMHaH7UoZl9bldEe5Pzhmn9C5PmAdCdPYVCD7/Vq+Vm2TwB/iMfhgTl2lMcxHseVOCZeP8JjXQgBGdBCLIsWAd+7Z3zF+x2ZEukkUIdIs24F9AKYg18jgNmNakmA6HBnNxegXRnt6Y6Bf77bz/GXRDojwV/v9+E+wePJwTn21OA8OzPkx1kR+G+8foq/f2LQF+Iw/xw+j+9ZEanRKhdgXqREUoJB0SfoFqNDOUWCrFOhqABm4Q8JYH6XZhIgKECLWH4gU5+CGO0ZUNKeEvwCUh6ovVHjA/yTAnqAfp7HM8ML7CM8LvLYEI8IvH5eCIHrTwoR0CIcEK3B/olV73fwe7IlQDkGxMSZHCJVU6EsO8RBAczDrwhgZ4ty9R8ICF2LThHI+5H6AH4sP8AMLCahMA6PoUiMxqBDipwcaQlqZsB5aHKVHePx5NQqO8Pj/PQquzizyp6bWWNXZtfYizyu8Xhlbo29qgSeXxPv4zpcv8E/d4F//uy0/3343nUeB/jv4Pfwu/h9lAPlmeSB8g2P+OXtE+XHvwP/nrz4t1Xy99msAJXCLwSwtz+/6y1AuPZHLdrPAQqnPqNitGdW5PxLouZHTY3UBenO6UG/xkftfnlkgb0wuoNdG9vBXuHx2vhOdv2JJ4rxOn/+6thO7/2r/DpcvyFahNM8kBahfwAJ0BKgpcHvos8xWewPBFOhuFbAVguQBfwlASwdTuGyAOrIjxzzbxfrb+SojxzrR+qDPByjPeigroi0R8KPnP7C8Dy7xEG+IsD3oD94kF1fX2fXjxxhN44dK8b1o0fZ9cOHvfchA66HMM/yz1/gIuD7kBKd4i3BATFKtChGh2ZCqZDsEOv6ApWmQWkFyAr+lp5lLoDFk1lcFyA844tadJCnFIVQ7Y/JqTmR9+8VHV7k/MdFzQ/4AS9qc9T4HviA/sQJduPUKXbjzBl249w5dvPpp73HG2fPshtPPeW9j+twPVqEq4oEaAmQDq2LjjFGh3aL/gDKMyZGhUy2AmkEyBL+RAFMHEtEAgTTH9SiyP3lmL9a+6P2xTj9qhjtQYf3lEh7Lgn4AfH1Q4f8mp4DfvP8eXZzY4PdvHyZ3bpyhd164QXvEc+91/n7ngjHj3ufe02R4DyXCn0CdIwxd4BUCKmX2gqgfKVhUb/8unkBUwJkDX9Lb4wAps7kclWAuPQHAKFTiREWNfeXtf+yqP0x1IkU5azI+a/Imh/wc5hR49+8eNGH/pVX2O2PfpTd/vjH2e1PfMJ/5M/xOoTAdV6LgNaAfx4SIR1Cn2CDd47xO0i19otWAOVQ+wKDyohQZygNqnQ0KEkAE/BrBTB5IJ3rAqhrfuTQ58jIipdWIL0YE8OeMvdHLi5r/6e81Mfv8F4TaY9X8wN+XrvfeukldvtjH2O3P/Upduezn2V3vvAFdudLX/If+XO8jvdx3c1Ll3wJ0BLw73l5zO8YX+YCIMWSrQCWUaAVWhDDouE0SM4O69YIZSmAKfgjApg+jdFlAcLpT4eY+IIAkfQHs7JieQNyf3R8UfujlkZt7XV4kfMj7UHND/h5TX/nM59hd7/yFXb3G99g9771LXbv299m9955h919+2129803vffRKty6ds2T5sbp0973oGOMVOiF2TV2TnSI0Rd4XBkRwoiUmgaZ6AfoBDAJf0AAG0eRkgDB/B95NMbWB5RZ31kx47ssR37EDC9y/+fU2p+nMMjpkfagZvfg/9rXPOjvf+977P6Pf8we/PSn3uP973+f3fvOd9jdt97yW4M33vDTIfQJRCqE732JC4C+APoaGBbVpUHB0aBgPyBrAUzDXxTA1jm8JEBYgEk2JgRQ8//dYugTQ5Iy/cFM7vMjIvdfX/dGe7zUBzk/T29Q83vw//CH7MEvfsEe/vrX7OHvfsce/uY37MEvf8nu/+hHvgS8Jbj96U+zW6++6qdCvBXBECn6Ai9zATCLLNMgpF8rodEgtR+gDodm0RFW+bABvyeAzUOoXRdALnsuLXzzBVCHP+dD+f8xMe7/kXD6g9z/8mWvg4taHWkPan7A/94f/sAe/fnP7NHf/sYevfsue++Pf/Ql4C3B3W9+k9353Oe8VuPm88/7fYGjR/3Jsrk1r5ON3zsu+wFiTsAXYDrSEc7FdIQzEcAw/CkFyO4EdhIgKEAhIsB0SQDeAT0oxv7PiNEf5OmY2fU6v+fO+ekPcn/e0UXOj3QHNT/gf/8f/2D//fe/2fv//Cd79Je/sIe//S27/5OfeK3EnS9+0e8LIA3CXAE6w/x7X+MCoJ+B/sYJdTg01BFOMxJUsQAW4G/tXSknQHbwkwDRIVBVgDEhgBwBAnhSANkBVgUAuAAYIGO0B2Aj50fag5of8LP//Y/99z//YY/+/nf28Pe/Zw9+/nN277vfZXe+/GV2+5OfZLeuXvX7AWI0yBNgpCTAoSQB8tUSIDv4ywiQLfwkwNZbgLNpWoB33vFbAJ7zI+1BzQ/43//Xv9ijv/7VbwG4IF4LwIVJ0wIcqrkWIFv4EwTIHn4SoLI+wEXRB0CujrU9yN0DfYC33/ZyfOT6yPmR9qDmB/zv/elP7MGvfsXu/+AHfh/g85+P9AEggLYP0Of3ARZi+gD2BMge/hgBzMBPAmxhFKg/OgrkLX84fNifA1BHgd580xvlwWgPJECNj7QHjx78vHVA+nP3q1+tj1EgC/BrBDAHPwmwmXmAmeI8wBFvDVDCPAD6AXIe4K23fAl4S4AOL3J+pD2o+T34v/710jwA8v8LF9iNkye9eYCXxTzAhRqZB7ABf0gAs/CTAPqZ4NEyM8GYkT0xGOwIv66bCUZnGKkQbwmQ5nizwBx6POI5an4PfnR+QzPBSH+iM8Fz3jqkvTEzwT2GZ4JtwK8IYB5+1wWoZC3QMSUNCqwFwkI49AV4KgOoUbMjvcE4P4Y6MdrjrQdCzs9f92p+wP/ss/4yabEqNG4tkK4DrFsSbWItkA34hQB24CcBokOhnSlWg8obYVArn1PWAxWXQuMeAEiA/gCWP/Pc3lsUh5WgvLb3HrEIjr/upT2o+QE/lkCsr5dWg474q0GfDK0G3S3SnynLq0FtwO8LYAl+lwXY1P0AheD9AGvifgDZCqAvIG+GeU1KgJaApzPe/QC8NcDojicDB94b6uTPvdeR8/PrvJqfw49Z5ReLN8VE7wfYI+8HUNKfAUv3A9iAv7V3tZwA2cG/rX2SBFAESHtHWOmeAHFH2JC/LPpZ9aYY9Y4w3PCCFuHpp30hMM4v7whDhxc5v7gPAPCjY/2MGPr07wib09wRNm39jjAb8Lf2JQqQLfwkQPp7gieUVmBRWRjn3RM8KO8J9iVA+oIc3usYc7C9IVLME6BVkCHvCcb7vMP7snJP8DMx9wQvxdwT3KvZJMvEPcE24E8QIHv4XRdgK7tCyJ3gkIrIVOiI2AsILQGWLm+IjvFVcXM8avbX5a4QaBnEzhDeOL+6K4RIeyT8+N7jml0hbN0PXF6A7OGPEcAM/CRAdFc41J7YXycX2g90OGZTLCmB3B0CfYJzYjMsAP2c2CUCtfuLSgD6KyLduSRq/XNigyx8z2Ex6YV9gfaKcX+5OdZ4Vzj319f+ZgUwA79GAHPwkwD6VqA3aWe4gl6CA6JPcEy2BkIEtAjqrnAbI6Xd4fA6anxch+ufLO4MN1fcGQ6bYu0Ww55q6qMufssb3CRXL4A5+EMCmIWfBNj63qAzmu0R94nVomgNpAiYwT09GNwXVO4NenrQn+E9qewNelBsgbIq9gZdG18JwB/eG1SO/NjYG9QG/IoA5uEnAcrvDh3eGh1592hog1y5O/SyaA32CxHWRf9A7gx9Qgm5Q/QRUeMfDO0OvaTsDj1TZndoU/uCRgUwD78QwA78JIB+RKgwnHw+QFgCeTAGUpUlsc8/VmzK8wHUswEOiTiobIm+TwF/jxjqVM8H0MFfiDkfwOT26DbgTyVAVvBv6yABkk6ICR+PVIg5JGNSSYl2KAdlhE+IWROgy1Ni5Akxe0WNL8GfV45KWog5ISZfhRNibMDf2reWLECW8G/rmHJ+d2jdTtH50G7R6BRjaBQTZMNix+jx0RU2JXaNnuOQLoidoxfF7tHLPFbELtKPT/ixTwn52pq4blns/rwovmfHmP+9M+J3xpWdoFGOflEu3W7QnRn+TdIIkCX8iQJkDX9YADokL+GUyFwwHVJPiRxSzguTx6JOx5wQqYZ6UuS0cjjeWFfpSCRsgd6bj54SGXcqjMlTIm3AHyuACfhJgK2dE9wZc06wPBx7NCSDPCN4WonwWcHqOcH4Hnky5Jg4JxijPeGD8VosnxNsA36tAKbgJwE2c1J8SQJ1iHQzJ8WPKRF3UrwEX54NjJRHHoPUUeWT4m3AHxHAJPwkQHJZmjRzBHLRXHsueGq8KkKvIoM8QT4uBsR1Evoe5VDsvFiXJFOeuNGeJoN/C50AJuEPCGAafhKgfFmSJGjTiuCnRt0hIYqRDz7vUaCXqU4+V0p3sCxDTXlswq8TwDT8RQFswE8CpCuLKkEaETqVfgKA7hJwh6NLAV5Cn1M6uW3iwD4VfJvwhwWwAb8ngC34SYD0ZWnStAY6EVQZpBC5kBidCuw55VoJvVrjY4hTrfVtwr95ASqHfxMCVA4/CbD5suhaA1UEKUNYiLhQgZfQqzV+lxiStQ3+5gXIBv62/sfTCJAN/E0d0yTAFsuSJEKzGDVqUaJVEy0B4CeKn1VTnbwyItVUhb9FOgGygz+FANnBTwJUVpYmTWoUFiIoRTS2h4AP1/ZyTqJaf4vyAmQLfxkBsoWfBMiuLEkypI3wd9TC3yVZgOzhTxAge/hJADNlaaogau3vEi+AGfhjBDADPwlAZdmaAObg1whgDn4SgMqyeQHMwh8SwCz8JACVZXMCmIdfEcA8/E05EoDKsgkBLMAvBLADPwlAZclOgGzgLy9AhvA35WZIACpLBgJkB39b/74EATKGnwSgslQuQLbwxwtgAH4SgMpSmQDZw68XwBD8tSQBQVd7ZakG/FEBDMNPAlBZNi+AOfiDAliAPyxAtSQg6GqrLGEmbMFfEsAS/LXSChB0tSuATfh9ASzD35SbrXorQNDVTln0tb8d+IUAduGXEf6H2xSBBKh+WXT//23D3zaQQgAT8CdJYEMEEqB6ZYn7f14N+NsG9icLYBL+chJQuBPVgj9RABvwN3X68VjnHIHgLPjVgz9WANvw64IAaWTgV2sCfq0AtQB/MOb1kQ/HQtnYnt8Rja5w7EwRu4JRiEZzYXeKWAxGty6WUkVL9x4/epJir7UT2G2t568E/ogABD/B7xL8AQEIfoLfNfiLAhD8BL+L8HsCEPwEv6vwJwtA8BP8DQ5/+8CBGAEIfoLfAfj1AhD8BL8j8EcFIPgJfofgDwpA8BP8jsFfEoDgJ/gdhN8XgOAn+B2FXxGA4Cf43YO/fdAToDbg7x7baz1Mwl/Y+BlFmag2/CkFMAt/NcCPipAd/AR2pSLYg7998IlyApiDvxbAj4hQAfwEchYi2IW/jACNX/MnCUDw15gABuBPEMA9+FUJKO2pMQkMwR8jgLvwyyD4a0gCg/BrBGjM0Z5sBaDRHmsCGIY/JICdcf76FoDgtyaABfgVAQj+8hJEJ7kIVoMSWIBfCGBvhrd+BdDP8BKo1RMgC/iTBTCwvKE+BYhf3kCgVkeArOBvHzwYI4ChtT31J0Dy2h4C1b4AWcKvF8Dgwrb6EqD8wjYC1a4AWcMfFcDwqs66FSBmVSeBak8AE/AHBbCwpLkuBUhY0kyg2hHAFPwlASyt5687Acqs5ydQzQtgEn5fAIs3s9SVACluZiFQzQpgGv6iALbu5KpvAZZIAIthA/72IS6AzdsY61eAJRKgVgTIEP6UAmR3D299CrBEAtSKABnD3zF0qJwA2d7AXn8CLJEAtSKAAfjLCJD97g31JcASCVArAhiCP0EAM1uXkAAUmxbAIPwxApjdt6dR4Jf79hCs9Qu/RgDzm1Y1ggDqplUErCEBLMAfEsDOjm31LkB4xzYC1oAAluBXBLC7XWGjwE8S1Df8QoDq7NXZKPCTBPULf7wAljaqbRT45Ua1BHF9wd8xtK4RwPIuzY0CvwyCuX7gjwpQ5S3Ka3Woc6tblBPctTHUGQd/UADan5/256/iLs3VgL8kAMFP8DsIvy8AwU/wOwq/RgCCn+B3B/6O4YAABD/B7xb8igAEP8HvHvxCAIKf4HcT/lQCEPwEf6PC3zF8OFkAgp/gb2T4EwUg+An+Roc/VgCCn+B3AX6tAAQ/we8K/BEBCH6C3yX4AwIQ/AS/a/AXBSD4CX4X4fcEIPgJflfh1wtA8BP8jsCfGz4SEoDgJ/gdgj8oAMFP8DsGf0kAgp/gdxB+XwCCn+B3FH6NAAQ/we8O/LmRgAAEP8HvFvyKAAQ/we8e/EIAgp/gdxP+lAIQ/AR/Y8KfGzlaTgCCn+BvXPjLCEDwE/yNDT/i/wGZSnEJUY1D0QAAAABJRU5ErkJggg==';

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const ICON_PNG_BYTES = decodeBase64(ICON_PNG_B64);

export function renderManifest() {
  return JSON.stringify({
    name: 'Slides Remote',
    short_name: 'Slides Remote',
    description: 'Touchpad laser pointer, slide picker, and live demo controller for HTML presentations',
    start_url: '/app',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#0b1120',
    theme_color: '#0b1120',
    icons: [
      {
        src: '/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any maskable'
      }
    ]
  }, null, 2);
}

export function renderServiceWorker({ cacheRemoteScript = true } = {}) {
  return `const CACHE_NAME = 'slides-remote-pwa-v5';
const CACHEABLE = new Set(['/app', '/manifest.webmanifest', '/icon-192.png', '/apple-touch-icon.png'${cacheRemoteScript ? ", '/remote.js'" : ''}]);

function cacheableResponse(res) {
  return res.ok && !res.redirected && !/\\bprivate\\b/i.test(res.headers?.get('Cache-Control') || '');
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => Promise.all([...CACHEABLE].map(async path => {
      const res = await fetch(path, { redirect: 'error' });
      if (cacheableResponse(res)) await cache.put(path, res);
    })))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('slides-remote-pwa-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers?.has('Authorization')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!CACHEABLE.has(url.pathname) || url.search) return;

  const network = fetch(req);
  event.waitUntil(network.then(async (res) => {
    if (!cacheableResponse(res)) return;
    const copy = res.clone();
    const cache = await caches.open(CACHE_NAME);
    await cache.put(req, copy);
  }).catch(() => {}));
  event.respondWith(caches.match(req, { cacheName: CACHE_NAME })
    .catch(() => undefined).then(cached => cached || network));
});
`;
}

export function renderMobileControllerPage({ inlineRemoteJs = null, defaultRelays = [], relayLabel = '' } = {}) {
  const cleanRelays = Array.isArray(defaultRelays)
    ? defaultRelays.map(u => String(u || '').trim().replace(/\/+$/, '')).filter(u => /^https?:\/\//i.test(u))
    : [];
  const mountOptsJson = JSON.stringify({
    defaultRelays: cleanRelays,
    relayLabel: String(relayLabel || '')
  }).replace(/</g, '\\u003c');

  const scriptTag = inlineRemoteJs
    ? `<script>${inlineRemoteJs.replace(/<\/script/gi, '<\\/script')}</script>`
    : `<script src="/remote.js"></script>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="Slides Remote" />
  <meta name="theme-color" content="#0b1120" />
  <title>Slides Remote</title>
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  <link rel="icon" type="image/png" href="/icon-192.png" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #0b1120;
      color: #f1f5f9;
      width: 100%;
      height: 100%;
      min-height: 100dvh;
      overflow: hidden;
      overscroll-behavior: none;
      -webkit-tap-highlight-color: transparent;
    }
    #sr-mobile-root {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }
    input[type="range"] { accent-color: #1d5ca8; }
  </style>
</head>
<body>
  <div id="sr-mobile-root"></div>
  ${scriptTag}
  <script>
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    SlideRemote.mountMobileController(document.getElementById('sr-mobile-root'), ${mountOptsJson});
  </script>
</body>
</html>`;
}
