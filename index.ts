import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Cell, getMethodId } from "@ton/core";
import { runtime, text } from "ton-assembly";

type Lang = "Tact" | "Tolk" | "FunC" | "unknown";
type InputFormat = "auto" | "binary" | "base64" | "hex";

type Detection = {
    lang: Lang;
    reasons: string[];
    root: string[];
    methods: number[];
    assembly?: string;
};

const lazyDeploymentCompletedId = getMethodId("lazy_deployment_completed");

function usage(): never {
    console.error(`Usage:
  bun run index.ts <boc-file-or-string> [--format auto|binary|base64|hex] [--json] [--asm]

Examples:
  bun run index.ts contract.boc
  bun run index.ts te6cck... --format base64
  bun run index.ts b5ee9c... --format hex`);
    process.exit(1);
}

function parseArgs(argv: string[]) {
    let input: string | undefined;
    let format: InputFormat = "auto";
    let json = false;
    let asm = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") {
            usage();
        } else if (arg === "--json") {
            json = true;
        } else if (arg === "--asm") {
            asm = true;
        } else if (arg === "--format" || arg === "-f") {
            const next = argv[i + 1] as InputFormat | undefined;
            if (!next || !["auto", "binary", "base64", "hex"].includes(next)) {
                usage();
            }
            format = next;
            i += 1;
        } else if (!input) {
            input = arg;
        } else {
            usage();
        }
    }

    if (!input) {
        usage();
    }

    return { input, format, json, asm };
}

async function readInput(input: string, format: InputFormat): Promise<Buffer> {
    if (existsSync(input)) {
        const bytes = await readFile(input);
        if (format === "binary") {
            return bytes;
        }
        const textContent = bytes.toString("utf8").trim();
        if (format === "base64") {
            return Buffer.from(textContent, "base64");
        }
        if (format === "hex") {
            return Buffer.from(textContent, "hex");
        }
        return decodeAuto(bytes, textContent);
    }

    const trimmed = input.trim();
    if (format === "binary") {
        return Buffer.from(trimmed);
    }
    if (format === "base64") {
        return Buffer.from(trimmed, "base64");
    }
    if (format === "hex") {
        return Buffer.from(trimmed, "hex");
    }
    return decodeAuto(Buffer.from(trimmed), trimmed);
}

function decodeAuto(bytes: Buffer, textContent: string): Buffer {
    if (canParseBoc(bytes)) {
        return bytes;
    }

    const compact = textContent.replace(/^["']|["']$/g, "").replace(/\s+/g, "");
    if (/^[0-9a-fA-F]+$/.test(compact) && compact.length % 2 === 0) {
        const decoded = Buffer.from(compact, "hex");
        if (canParseBoc(decoded)) {
            return decoded;
        }
    }

    const decoded = Buffer.from(compact, "base64");
    if (canParseBoc(decoded)) {
        return decoded;
    }

    return bytes;
}

function canParseBoc(buffer: Buffer): boolean {
    try {
        return Cell.fromBoc(buffer).length > 0;
    } catch {
        return false;
    }
}

export function detectLangFromBoc(buffer: Buffer, includeAssembly = false): Detection {
    let root: Cell;
    try {
        const cells = Cell.fromBoc(buffer);
        if (!cells[0]) {
            return failure("empty BOC");
        }
        root = cells[0];
    } catch (error) {
        return failure(error instanceof Error ? error.message : "invalid BOC");
    }

    try {
        const instructions = runtime.decompileCell(root);
        const printed = text.print(instructions);
        const rootNames = instructions.map(instruction => instruction.$);
        const methods = collectMethodIds(instructions);
        const reasons: string[] = [];

        if (hasInstruction(instructions, name => name.startsWith("INMSG_"))) {
            reasons.push("contains INMSG_* instruction");
            return build("Tolk", reasons, rootNames, methods, includeAssembly ? printed : undefined);
        }

        if (hasTolkThrowingExternalMethod(instructions)) {
            reasons.push("contains method -1 that throws 65534");
            return build("Tolk", reasons, rootNames, methods, includeAssembly ? printed : undefined);
        }

        if (methods.includes(lazyDeploymentCompletedId)) {
            reasons.push(`contains get method lazy_deployment_completed (${lazyDeploymentCompletedId})`);
            return build("Tact", reasons, rootNames, methods, includeAssembly ? printed : undefined);
        }

        if (hasTactStdMessageBuilder(instructions)) {
            reasons.push("contains Tact std message builder pattern");
            return build("Tact", reasons, rootNames, methods, includeAssembly ? printed : undefined);
        }

        if (hasHugePushIntLongEqualIfjmpref(instructions)) {
            reasons.push("contains PUSHINT_LONG >250 bits followed by EQUAL IFJMPREF");
            return build("Tact", reasons, rootNames, methods, includeAssembly ? printed : undefined);
        }

        if (hasTactGlobalsInitPattern(instructions)) {
            reasons.push("contains Tact globals init pattern");
            return build("Tact", reasons, rootNames, methods, includeAssembly ? printed : undefined);
        }

        if (hasRootLevelPopC3(instructions)) {
            reasons.push("root level contains POP c3");
            return build("Tact", reasons, rootNames, methods, includeAssembly ? printed : undefined);
        }

        if (hasStandardRootDispatch(instructions)) {
            reasons.push("standard root dispatch, falls through to FunC default");
        } else {
            reasons.push("not Tact-specific and root is non-standard, falls through to FunC default");
        }
        return build("FunC", reasons, rootNames, methods, includeAssembly ? printed : undefined);
    } catch (error) {
        return failure(error instanceof Error ? error.message : "decompile failed");
    }
}

function failure(reason: string): Detection {
    return { lang: "unknown", reasons: [reason], root: [], methods: [] };
}

function build(lang: Lang, reasons: string[], root: string[], methods: number[], assembly?: string): Detection {
    return { lang, reasons, root, methods, assembly };
}

function hasInstruction(value: unknown, predicate: (name: string) => boolean): boolean {
    if (Array.isArray(value)) {
        return value.some(item => hasInstruction(item, predicate));
    }
    if (!isInstructionLike(value)) {
        return false;
    }

    if (predicate(value.$)) {
        return true;
    }

    for (const [key, child] of Object.entries(value)) {
        if (key === "$" || key === "loc") {
            continue;
        }
        if (Array.isArray(child) || isInstructionLike(child)) {
            if (hasInstruction(child, predicate)) {
                return true;
            }
        }
    }

    return false;
}

function collectMethodIds(value: unknown, result: number[] = []): number[] {
    if (Array.isArray(value)) {
        for (const item of value) {
            collectMethodIds(item, result);
        }
        return result;
    }
    if (!isInstructionLike(value)) {
        return result;
    }

    if (value.$ === "DecompiledMethod" && typeof value.id === "number") {
        result.push(value.id);
    }

    for (const child of Object.values(value)) {
        if (Array.isArray(child) || isInstructionLike(child)) {
            collectMethodIds(child, result);
        }
    }

    return result;
}

function hasTolkThrowingExternalMethod(value: unknown): boolean {
    if (Array.isArray(value)) {
        return value.some(item => hasTolkThrowingExternalMethod(item));
    }
    if (!isInstructionLike(value)) {
        return false;
    }

    if (value.$ === "DecompiledMethod" && value.id === -1 && Array.isArray(value.instructions)) {
        return isThrowing65534Method(value.instructions);
    }

    for (const child of Object.values(value)) {
        if (Array.isArray(child) || isInstructionLike(child)) {
            if (hasTolkThrowingExternalMethod(child)) {
                return true;
            }
        }
    }

    return false;
}

function isThrowing65534Method(instructions: unknown[]): boolean {
    if (instructions.length !== 2) {
        return false;
    }

    const [push, throwInstruction] = instructions;
    return (
        isInstructionLike(push) &&
        push.$ === "PUSHINT_LONG" &&
        isIntValue(push.arg0, 65534) &&
        isInstructionLike(throwInstruction) &&
        throwInstruction.$ === "THROWANY"
    );
}

function hasTactStdMessageBuilder(value: unknown): boolean {
    if (Array.isArray(value)) {
        if (containsTactStdMessageBuilderSequence(value)) {
            return true;
        }
        return value.some(item => hasTactStdMessageBuilder(item));
    }
    if (!isInstructionLike(value)) {
        return false;
    }

    for (const [key, child] of Object.entries(value)) {
        if (key === "$" || key === "loc") {
            continue;
        }
        if (Array.isArray(child) || isInstructionLike(child)) {
            if (hasTactStdMessageBuilder(child)) {
                return true;
            }
        }
    }

    return false;
}

function containsTactStdMessageBuilderSequence(value: unknown[]): boolean {
    for (let index = 0; index <= value.length - 9; index += 1) {
        if (
            isInstruction(value[index], "NEWC") &&
            isSliceConst(value[index + 1], ["x{6_}", "b{01}"]) &&
            isInstructionWithInt(value[index + 2], "STI", 1) &&
            isSliceConst(value[index + 3], ["x{1_}", "b{000}"]) &&
            isInstruction(value[index + 4], "STSLICE") &&
            isInstruction(value[index + 5], "SWAP") &&
            isInstruction(value[index + 6], "STGRAMS") &&
            isPushInt(value[index + 7], [105, 106]) &&
            isInstruction(value[index + 8], "STZEROES")
        ) {
            return true;
        }
    }

    return false;
}

function isInstruction(value: unknown, name: string): boolean {
    return isInstructionLike(value) && value.$ === name;
}

function isInstructionWithInt(value: unknown, name: string, expected: number): boolean {
    return isInstructionLike(value) && value.$ === name && isIntValue(value.arg0, expected);
}

function isSliceConst(value: unknown, expected: string[]): boolean {
    return isInstructionLike(value) && value.$ === "STSLICECONST" && expected.includes(String(value.arg0));
}

function isPushInt(value: unknown, expected: number[]): boolean {
    return (
        isInstructionLike(value) &&
        value.$.startsWith("PUSHINT") &&
        expected.some(number => isIntValue(value.arg0, number))
    );
}

function hasHugePushIntLongEqualIfjmpref(value: unknown): boolean {
    if (Array.isArray(value)) {
        if (containsHugePushIntLongEqualIfjmprefSequence(value)) {
            return true;
        }
        return value.some(item => hasHugePushIntLongEqualIfjmpref(item));
    }
    if (!isInstructionLike(value)) {
        return false;
    }

    for (const [key, child] of Object.entries(value)) {
        if (key === "$" || key === "loc") {
            continue;
        }
        if (Array.isArray(child) || isInstructionLike(child)) {
            if (hasHugePushIntLongEqualIfjmpref(child)) {
                return true;
            }
        }
    }

    return false;
}

function containsHugePushIntLongEqualIfjmprefSequence(value: unknown[]): boolean {
    for (let index = 0; index <= value.length - 3; index += 1) {
        const push = value[index];
        if (
            isInstructionLike(push) &&
            push.$ === "PUSHINT_LONG" &&
            bitLength(push.arg0) > 250 &&
            isInstruction(value[index + 1], "EQUAL") &&
            isInstruction(value[index + 2], "IFJMPREF")
        ) {
            return true;
        }
    }

    return false;
}

function hasTactGlobalsInitPattern(value: unknown): boolean {
    if (Array.isArray(value)) {
        if (containsTactGlobalsInitSequence(value)) {
            return true;
        }
        return value.some(item => hasTactGlobalsInitPattern(item));
    }
    if (!isInstructionLike(value)) {
        return false;
    }

    for (const [key, child] of Object.entries(value)) {
        if (key === "$" || key === "loc") {
            continue;
        }
        if (Array.isArray(child) || isInstructionLike(child)) {
            if (hasTactGlobalsInitPattern(child)) {
                return true;
            }
        }
    }

    return false;
}

function containsTactGlobalsInitSequence(value: unknown[]): boolean {
    for (let index = 0; index <= value.length - 7; index += 1) {
        if (matchesTactGlobalsInitSequence(value, index, 0)) {
            return true;
        }
        if (matchesTactGlobalsInitSequence(value, index, 2)) {
            return true;
        }
    }

    return false;
}

function matchesTactGlobalsInitSequence(value: unknown[], index: number, extraGlobOffset: 0 | 2): boolean {
    if (
        !isInstructionWithInt(value[index], "TUPLE", 4) ||
        !isInstructionWithInt(value[index + 1], "SETGLOB", 1)
    ) {
        return false;
    }

    if (
        extraGlobOffset === 2 &&
        !(
            isInstructionWithInt(value[index + 2], "XCHG_0I", 2) &&
            isInstructionWithInt(value[index + 3], "SETGLOB", 2)
        )
    ) {
        return false;
    }

    return (
        isInstructionWithInt(value[index + 2 + extraGlobOffset], "PUSHCTR", 4) &&
        isInstruction(value[index + 3 + extraGlobOffset], "CTOS") &&
        isInstruction(value[index + 4 + extraGlobOffset], "LDREF") &&
        isInstruction(value[index + 5 + extraGlobOffset], "SWAP") &&
        isInstructionWithInt(value[index + 6 + extraGlobOffset], "SETGLOB", 2 + extraGlobOffset / 2)
    );
}

function bitLength(value: unknown): number {
    if (typeof value !== "bigint" && typeof value !== "number") {
        return 0;
    }

    const integer = typeof value === "bigint" ? value : BigInt(value);
    const absolute = integer < 0n ? -integer : integer;
    return absolute.toString(2).length;
}

function isIntValue(value: unknown, expected: number): boolean {
    return value === expected || value === BigInt(expected);
}

function hasRootLevelPopC3(instructions: Array<{ $: string; arg0?: unknown }>): boolean {
    return instructions.some(instruction => instruction.$ === "POPCTR" && instruction.arg0 === 3);
}

function isInstructionLike(value: unknown): value is Record<string, unknown> & { $: string } {
    return typeof value === "object" && value !== null && "$" in value && typeof (value as { $: unknown }).$ === "string";
}

function hasStandardRootDispatch(instructions: Array<{ $: string; arg0?: unknown }>): boolean {
    const root = instructions.filter(instruction => instruction.$ !== "SETCP");
    if (root.length < 3) {
        return false;
    }

    const first = root[0]?.$;
    const second = root[1]?.$;
    const last = root[root.length - 1];

    return (
        first === "DICTPUSHCONST" &&
        typeof second === "string" &&
        /^DICT.*GET.*JMP/.test(second) &&
        isThrow11(last)
    );
}

function isThrow11(instruction: { $: string; arg0?: unknown } | undefined): boolean {
    if (!instruction) {
        return false;
    }
    return (instruction.$ === "THROW" || instruction.$ === "THROWARG") && instruction.arg0 === 11;
}

if (import.meta.main) {
    const args = parseArgs(process.argv.slice(2));
    const buffer = await readInput(args.input, args.format);
    const detection = detectLangFromBoc(buffer, args.asm);

    if (args.json) {
        console.log(JSON.stringify(detection, null, 2));
    } else {
        console.log(detection.lang);
        if (args.asm && detection.assembly) {
            console.log(detection.assembly);
        }
    }
}
