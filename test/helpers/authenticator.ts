import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";

/** What a browser answers to a registration challenge, from a new key pair and without attestation. */
export async function registerPasskey(challenge: string, origin: string): Promise<RegistrationResponseJSON> {
	const { publicKey } = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
	const jwk = (await crypto.subtle.exportKey("jwk", publicKey)) as JsonWebKey;
	const cose = isoCBOR.encode(
		new Map<number, number | Uint8Array>([
			[1, 2], // kty: EC2
			[3, -7], // alg: ES256
			[-1, 1], // crv: P-256
			[-2, isoBase64URL.toBuffer(jwk.x!)],
			[-3, isoBase64URL.toBuffer(jwk.y!)],
		]),
	);
	const id = crypto.getRandomValues(new Uint8Array(16));
	const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(new URL(origin).hostname)));
	// Flags: user present, user verified, credential data included. Then the counter, the AAGUID and the id's length.
	const authData = new Uint8Array([...rpIdHash, 0x45, 0, 0, 0, 0, ...new Uint8Array(16), 0, id.length, ...id, ...cose]);
	const attestationObject = isoCBOR.encode(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]) as never);
	const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }));
	const credentialId = isoBase64URL.fromBuffer(id);
	return {
		id: credentialId,
		rawId: credentialId,
		type: "public-key",
		clientExtensionResults: {},
		response: { clientDataJSON: isoBase64URL.fromBuffer(clientData), attestationObject: isoBase64URL.fromBuffer(attestationObject), transports: ["internal"] },
	};
}
