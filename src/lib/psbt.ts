import { Transaction } from "@arkade-os/sdk";

// Display only; never sign or broadcast the result. scure's script check rejects real PSBTs
// with a witnessScript on a taproot input.
export function decodePsbt(base64: string): Transaction {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return Transaction.fromPSBT(bytes, { disableScriptCheck: true });
}
