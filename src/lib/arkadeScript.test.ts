import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { DefaultVtxo, EmulatorPacket, Extension, Transaction, VHTLC } from "@arkade-os/sdk";
import {
    describeTapscript,
    emulatorEntries,
    emulatorScripts,
    extractSpendPath,
    type SpendPathInput,
} from "@/lib/arkadeScript";
import { decodePsbt } from "@/lib/psbt";

const USER_KEY = hex.decode("3f56f2ac74b1785604fd0c2c025ce59b473a3fea6504dff2b803b0f24a251c42");
const OPERATOR_KEY = hex.decode("8202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c");

function leaf(scriptHex: string): NonNullable<SpendPathInput["tapLeafScript"]>[number] {
    return [
        { version: 193, internalKey: new Uint8Array(32), merklePath: [] },
        hex.decode(`${scriptHex}c0`),
    ];
}

function controlBlock(): Uint8Array {
    const block = new Uint8Array(33);
    block[0] = 0xc0;
    return block;
}

describe("describeTapscript", () => {
    it("shows a multisig's bytes and opcodes without assigning a protocol role", () => {
        const vtxo = new DefaultVtxo.Script({
            pubKey: USER_KEY,
            serverPubKey: OPERATOR_KEY,
            csvTimelock: { value: 144n, type: "blocks" },
        });
        const info = describeTapscript(hex.decode(vtxo.forfeitScript));
        expect(info.scriptHex).toBe(vtxo.forfeitScript);
        expect(info.asm).toEqual([
            hex.encode(USER_KEY),
            "OP_CHECKSIGVERIFY",
            hex.encode(OPERATOR_KEY),
            "OP_CHECKSIG",
        ]);
        expect(info).not.toHaveProperty("label");
    });

    it("preserves conditional scripts without guessing the contract", () => {
        const contract = new VHTLC.Script({
            sender: USER_KEY,
            receiver: OPERATOR_KEY,
            server: OPERATOR_KEY,
            preimageHash: new Uint8Array(20).fill(0xab),
            refundLocktime: 800000n,
            unilateralClaimDelay: { value: 100n, type: "blocks" },
            unilateralRefundDelay: { value: 101n, type: "blocks" },
            unilateralRefundWithoutReceiverDelay: { value: 102n, type: "blocks" },
        });
        const info = describeTapscript(hex.decode(contract.claimScript));
        expect(info.scriptHex).toBe(contract.claimScript);
        expect(info.asm).toContain("OP_HASH160");
        expect(info).not.toHaveProperty("label");
    });

    it("decodes unfamiliar valid leaves without a known closure template", () => {
        expect(describeTapscript(hex.decode("515293"))).toMatchObject({
            scriptHex: "515293",
            asm: ["1", "2", "OP_ADD"],
        });
    });

    it("preserves bytes when malformed push data cannot be disassembled", () => {
        expect(describeTapscript(hex.decode("4c0201"))).toMatchObject({
            scriptHex: "4c0201",
            asm: [],
        });
    });

    it("preserves an empty script", () => {
        expect(describeTapscript(new Uint8Array())).toMatchObject({ scriptHex: "", asm: [] });
    });
});

describe("extractSpendPath", () => {
    it("detects a key-path signature without leaves", () => {
        expect(extractSpendPath({ tapKeySig: new Uint8Array(64).fill(1) })?.kind).toBe("key-path");
    });

    it("detects a finalized key-path witness", () => {
        expect(extractSpendPath({ finalScriptWitness: [new Uint8Array(64).fill(1)] })?.kind).toBe(
            "key-path",
        );
    });

    it("returns all distinct PSBT leaves, including scripts without known templates", () => {
        const path = extractSpendPath({ tapLeafScript: [leaf("51"), leaf("52"), leaf("51")] });
        expect(path?.kind).toBe("script-path");
        if (!path || path.kind !== "script-path") throw new Error("expected script path");
        expect(path.scripts.map((script) => script.scriptHex)).toEqual(["51", "52"]);
    });

    it("strips only the PSBT leaf version and keeps an empty leaf", () => {
        const path = extractSpendPath({ tapLeafScript: [leaf("")] });
        if (!path || path.kind !== "script-path") throw new Error("expected script path");
        expect(path.scripts[0].scriptHex).toBe("");
    });

    it("retains malformed script bytes from a PSBT leaf", () => {
        const path = extractSpendPath({ tapLeafScript: [leaf("4c0201")] });
        if (!path || path.kind !== "script-path") throw new Error("expected script path");
        expect(path.scripts[0]).toMatchObject({ scriptHex: "4c0201", asm: [] });
    });

    it("uses the finalized witness leaf instead of PSBT candidates", () => {
        const path = extractSpendPath({
            tapLeafScript: [leaf("52")],
            finalScriptWitness: [new Uint8Array(64), hex.decode("51"), controlBlock()],
        });
        if (!path || path.kind !== "script-path") throw new Error("expected script path");
        expect(path.scripts.map((script) => script.scriptHex)).toEqual(["51"]);
    });

    it("uses a finalized key-path witness instead of PSBT candidates", () => {
        expect(
            extractSpendPath({
                tapLeafScript: [leaf("51")],
                finalScriptWitness: [new Uint8Array(64).fill(1)],
            })?.kind,
        ).toBe("key-path");
    });

    it("ignores an annex after a finalized script-path witness", () => {
        const path = extractSpendPath({
            finalScriptWitness: [
                new Uint8Array(64),
                hex.decode("51"),
                controlBlock(),
                hex.decode("5001"),
            ],
        });
        if (!path || path.kind !== "script-path") throw new Error("expected script path");
        expect(path.scripts[0].scriptHex).toBe("51");
    });

    it("ignores an annex after a finalized key-path signature", () => {
        expect(
            extractSpendPath({
                finalScriptWitness: [new Uint8Array(64).fill(1), hex.decode("5001")],
            })?.kind,
        ).toBe("key-path");
    });

    it("does not mistake malformed control-block data for a revealed script", () => {
        const invalid = new Uint8Array(34);
        invalid[0] = 0xc0;
        expect(
            extractSpendPath({
                finalScriptWitness: [new Uint8Array(64), hex.decode("51"), invalid],
            })?.kind,
        ).toBe("unknown");
    });

    it("does not interpret a compressed public key in a segwit witness as a control block", () => {
        const publicKey = new Uint8Array(33);
        publicKey[0] = 0x02;
        expect(
            extractSpendPath({ finalScriptWitness: [new Uint8Array(72), publicKey] })?.kind,
        ).toBe("unknown");
    });

    it("reports unavailable leaf data for script signatures without leaves", () => {
        expect(
            extractSpendPath({
                tapScriptSig: [
                    [{ pubKey: USER_KEY, leafHash: new Uint8Array(32) }, new Uint8Array(64)],
                ],
            })?.kind,
        ).toBe("unknown");
    });

    it("returns null when no witness information is present", () => {
        expect(extractSpendPath({})).toBeNull();
        expect(extractSpendPath(null)).toBeNull();
    });
});

describe("live indexer regression: mutinynet tx e2316f56", () => {
    // PSBT exactly as returned by /v1/indexer/virtualTx/e2316f56... on mutinynet.
    // Input 0 reveals tapscripts; input 1 carries a key-path signature.
    const PSBT =
        "cHNidP8BAIgDAAAAAv8f/lsL1/ZYzDAaF0J15MOfD71FVFWWkzodJa8oklKIAAAAAAD/////4t0BZebZQmFcK66TdRlOFrzMmkLk0RR0rNCWais6BJIAAAAAAP////8CWigAAAAAAAAWABQVBI5BYzCEv8rpHQOzwrt/aseEQAAAAAAAAAAABFECTnMAAAAAAAEBKxAnAAAAAAAAIlEgfUHeS4k/se8aUxQdAXOcu9R5cA34vxbLApGEiYfiJ8lBFOFaevjFVQ+B5eHdf1k1BkdqaiYi6MJoSCqbsw5HyWvQZO24hFnIhxN6wvRcyw4cciBEHO0FK4wLg15zPEP8bl5A9i41zqpbpIdnYP/C49aoi+SJpLQoPXjly8mXKyX2f+trlfAhysueJBeQ9QO/vntxuJz7HXtEMJPA4WqBpx5aKEEUMBB4gI5Pe8Da3+KeNLHfjq8BCO8GsXIidAdevBB6Enpk7biEWciHE3rC9FzLDhxyIEQc7QUrjAuDXnM8Q/xuXkBt7hhIFObwIqTcqbwe4gd2CvSwqVC28MudpCXBdPXstRQw6WYnXyIlMcm1l9FFpiG/X6mX4EEIyJNzQEpQdZ4iQhXBUJKbdMGgSVS3i0tgNel6XgeKWg8o7JbVR7/ums6AOsDjPSco+SLPyqD9E72O8MYtH9vepPh6TEOGXHN/41dZfUUgMBB4gI5Pe8Da3+KeNLHfjq8BCO8GsXIidAdevBB6EnqtIOFaevjFVQ+B5eHdf1k1BkdqaiYi6MJoSCqbsw5HyWvQrMAAAQErSgEAAAAAAAAiUSB+8iB0dj6/afj0ghC58oBWmTZvMtu/hkqlAZSjolKA8wETQHfE6d5KesawLRqF9kJXwvVTA/hJl/EpuHSH9QDzhV0GoZ2zodeP+SPbdozzxr717r8GH8SdKHEohh6KE4blqa4AAAA=";
    const ARKADE_SCRIPT =
        "db03009d0494dc690474797065f86908726567697374657288166f6e636861696e5f6f75747075745f696e6465786573f869025b5d8817636f7369676e6572735f7075626c69635f6b6579732e30f869423033623762333639323639313333663137303536653635396638663632623161336164656236323137636162666636633231366139303432643864653538656566628817636f7369676e6572735f7075626c69635f6b6579732e31f8916975cd8ccf022c0193cdc9a269cd8c5500f7";

    it("preserves revealed scripts and the key-path spend", () => {
        const tx = decodePsbt(PSBT);
        expect(tx.inputsLength).toBe(2);

        const p0 = extractSpendPath(tx.getInput(0));
        expect(p0?.kind).toBe("script-path");
        if (!p0 || p0.kind !== "script-path") throw new Error("expected script path");
        expect(p0.scripts.length).toBeGreaterThan(0);
        expect(p0.scripts[0].asm).toContain("OP_CHECKSIG");
        expect(p0.scripts[0]).not.toHaveProperty("label");

        const p1 = extractSpendPath(tx.getInput(1));
        expect(p1?.kind).toBe("key-path");
    });

    it("binds the leaf to its Arkade Script only when the emulator tweak matches", () => {
        const tx = decodePsbt(PSBT);
        // Emulator Packet script of the VTXO created by the settling batch (tx a8909b19…)
        const arkadeScript = hex.decode(ARKADE_SCRIPT);
        const other = hex.decode("0474797065f8");

        const bound = extractSpendPath(tx.getInput(0), { arkadeScripts: [other, arkadeScript] });
        if (!bound || bound.kind !== "script-path") throw new Error("expected script path");
        expect(bound.scripts[0].arkadeScript?.scriptHex).toBe(ARKADE_SCRIPT);
        expect(bound.scripts[0].arkadeScript?.asm).toContain("OP_INSPECTINTENTMESSAGE");
        expect(bound.scripts[0].arkadeScript?.asm).toContain('"type"');

        const unbound = extractSpendPath(tx.getInput(0), { arkadeScripts: [other] });
        if (!unbound || unbound.kind !== "script-path") throw new Error("expected script path");
        expect(unbound.scripts[0].arkadeScript).toBeUndefined();
    });
});

describe("emulatorEntries", () => {
    function txWithEntry(witness: Uint8Array): Transaction {
        const tx = new Transaction();
        const packet = EmulatorPacket.create([{ vin: 1, script: hex.decode("51"), witness }]);
        tx.addOutput(Extension.create([packet]).txOut());
        return tx;
    }

    it("keeps the raw bytes of a witness that is not a serialized stack", () => {
        expect(emulatorEntries(txWithEntry(hex.decode("020100")))).toEqual([
            {
                vin: 1,
                script: { scriptHex: "51", asm: ["1"] },
                witnessHex: "020100",
                witness: undefined,
            },
        ]);
    });

    it("shows an empty witness as no items", () => {
        expect(emulatorEntries(txWithEntry(new Uint8Array()))[0]).toMatchObject({
            witnessHex: "",
            witness: [],
        });
    });

    it("finds nothing in a transaction without an Emulator Packet", () => {
        expect(emulatorEntries(new Transaction())).toEqual([]);
    });
});

describe("live indexer regression: mutinynet Arkade Script spend 908e062b", () => {
    // PSBT exactly as returned by /v1/indexer/virtualTx/908e062b... on mutinynet.
    const PSBT =
        "cHNidP8BAP1tAQMAAAABensjdZDeCGjEhpaEET7uV6Kz8r9rTl9mjNivAQt15REAAAAAAP////8DUMMAAAAAAAAiUSDzQWgK5Iy76NWn70K1axH17wZJaX0GPea1cWiMMqEZOAAAAAAAAAAA+WpM9kFSSwHwAQEAAGjUUZ0Az83JomkA0XzNx1TXfnx+fFHXfqh8IhADppNI4b3VIa9oB01dfJG5b+266ataYxbKM2uqSSOjdFNSeXzMaXwiEQIigUrvjMW6U0pZARxjHNGm8vA0SF78sF8sCkAVD5NYVXt8zIMCQCR6SKUa9cwQebEOpNm30zMQppFVFlCs+Qp+ONp84jrLZnedwqWMXE/qpz58/i0F8d/ZPo/vatRlMRQ/yDI1139AeeRAER0nvkcEwLLnXKLod9Ki/9nwv0BH+1+Ln52HMhQ7McHmQRCdUxNkVdhlHJ+wZ2cuIDglQSvuDrUF6CqclAAAAAAAAAAABFECTnMAAAAAAAEBK1DDAAAAAAAAIlEgDGyHyhzMmDucsm3SEXaGvToAB5VqbG7H3yCRkvb69XVBFMcktcTUypil+k5jwg+ausRlQBCyC3y+cBjjLlAk1gu2br5Ol8Q+a8wehxtP8SufHIoZ5kFBhr7a/Qakt9tQm/9ApPjq8/OtVpcZiyRXXFXr2vlgrxdT+vtbpqXetHzUp/IyLWTqC/cSi3S4wf/bsFn1ZYuvSEXCgslAdwO/okwJ9EIVwVCSm3TBoElUt4tLYDXpel4HiloPKOyW1Ue/7prOgDrAEPs3Y+AoZT0tvHTPxdUc2WTcaNZW0h1GGFDRecOosq8jIMcktcTUypil+k5jwg+ausRlQBCyC3y+cBjjLlAk1gu2rMAM3mFya2FkZXR3ZWFrQDDZTf0ytImq4bhrXMLFNheSgLGqWonvfEOpVvSd0YHNolpds9dHUHGJnfd8IU1PYdMXlR+B/seGQwPATAdDvjYK3nByZXZhcmt0eJYDAAAAAeUU4cMpfpb0WD7NGYz5JmsaFFTNNNDymbuH4F22PbdrAAAAAAD/////A1DDAAAAAAAAIlEg80FoCuSMu+jVp+9CtWsR9e8GSWl9Bj3mtXFojDKhGTj6Nd1MAgAAACJRII/e5Jhw3wPRnfiOXYroL33rBpG6oyN0j8Ad5bCC5q9bAAAAAAAAAAAEUQJOcwAAAAAI3nRhcHRyZWVQAcAoAwgAQLJ1IN/K7FWMfnjPPji4mLqKQ8+1cnJmuuMsXFs66zLFWKoLrAHAIiDHJLXE1MqYpfpOY8IPmrrEZUAQsgt8vnAY4y5QJNYLtqwAAAAA";
    const ARKADE_SCRIPT =
        "d4519d00cfcdc9a26900d17ccdc754d77e7c7e7c51d77ea87c221003a69348e1bdd521af68074d5d7c91b96fedbae9ab5a6316ca336baa4923a3745352797ccc697c22110222814aef8cc5ba534a59011c631cd1a6f2f034485efcb05f2c0a40150f9358557b7ccc";
    const WITNESS = [
        "247a48a51af5cc1079b10ea4d9b7d33310a691551650acf90a7e38da7ce23acb66779dc2a58c5c4feaa73e7cfe2d05f1dfd93e8fef6ad46531143fc83235d77f",
        "79e440111d27be4704c0b2e75ca2e877d2a2ffd9f0bf4047fb5f8b9f9d8732143b31c1e641109d53136455d8651c9fb067672e203825412bee0eb505e82a9c94",
    ];
    const MUTINYNET_SIGNER = "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a";

    it("decodes the Emulator Packet's input, Arkade Script and witness stack", () => {
        const [entry, ...rest] = emulatorEntries(decodePsbt(PSBT));
        expect(rest).toEqual([]);
        expect(entry).toMatchObject({
            vin: 0,
            script: { scriptHex: ARKADE_SCRIPT },
            witnessHex: `0240${WITNESS[0]}40${WITNESS[1]}`,
            witness: WITNESS,
        });
        expect(entry.script.asm.slice(0, 3)).toEqual([
            "OP_INSPECTNUMINPUTS",
            "1",
            "OP_NUMEQUALVERIFY",
        ]);
        expect(entry.script.asm).toContain("OP_CHECKSIGFROMSTACK");
    });

    it("binds the leaf through the operator signer key, which the emulator keys miss", () => {
        const tx = decodePsbt(PSBT);
        const arkadeScripts = emulatorScripts(tx);

        const unbound = extractSpendPath(tx.getInput(0), { arkadeScripts });
        if (!unbound || unbound.kind !== "script-path") throw new Error("expected script path");
        expect(unbound.scripts[0].arkadeScript).toBeUndefined();

        const bound = extractSpendPath(tx.getInput(0), {
            arkadeScripts,
            signerPubkeys: [MUTINYNET_SIGNER],
        });
        if (!bound || bound.kind !== "script-path") throw new Error("expected script path");
        expect(bound.scripts[0].arkadeScript?.scriptHex).toBe(ARKADE_SCRIPT);
    });
});
