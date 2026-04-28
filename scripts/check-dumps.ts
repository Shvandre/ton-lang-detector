import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { Cell } from "@ton/core";
import { Database } from "bun:sqlite";
import { detectLangFromBoc } from "../index";

type Compiler = "func" | "tact" | "tolk" | "fift";

type Row = {
    code_hash_hex: string;
    compiler: Compiler;
    known_contract_address: string | null;
};

const limit = Number(readOption("--limit") ?? "80");
const compiler = readOption("--compiler");
const dumpDb = readOption("--db") ?? "dumps/mainnet/index.sqlite";
const outDir = readOption("--out") ?? "tmp/dump-bocs";
const delayMs = Number(readOption("--delay-ms") ?? "300");
const fetchToncenter = process.argv.includes("--fetch-toncenter");
const toncenterApiKey = readOption("--toncenter-api-key") ?? process.env.TONCENTER_API_KEY;

const db = new Database(dumpDb, { readonly: true });
const where = compiler ? "where compiler = $compiler and known_contract_address is not null" : "where known_contract_address is not null";
const rows = db
    .query<Row, { $compiler?: string; $limit: number }>(
        `select code_hash_hex, compiler, known_contract_address
         from contracts
         ${where}
         order by compiler, code_hash_hex
         limit $limit`,
    )
    .all({ $compiler: compiler, $limit: limit });

await mkdir(outDir, { recursive: true });

const results = [];
for (const row of rows) {
    if (!row.known_contract_address) {
        continue;
    }

    const bocPath = join(outDir, `${row.code_hash_hex}.boc`);
    const cached = existsSync(bocPath) ? await readFile(bocPath) : undefined;
    const fetched = cached
        ? { ok: true as const, buffer: cached, cached: true }
        : fetchToncenter
          ? await fetchCode(row.known_contract_address)
          : { ok: false as const, error: `missing local BOC: ${bocPath}` };
    if (!fetched.ok) {
        results.push({ ...row, detected: "unknown", ok: false, skipped: fetched.error });
        await sleep(delayMs);
        continue;
    }

    const buffer = fetched.buffer;
    const actualHash = codeHash(buffer);
    if (actualHash !== row.code_hash_hex) {
        results.push({
            ...row,
            detected: "unknown",
            ok: false,
            skipped: `code hash mismatch: expected ${row.code_hash_hex}, got ${actualHash}`,
        });
        await sleep(delayMs);
        continue;
    }

    if (!fetched.cached) {
        await writeFile(bocPath, buffer);
        await sleep(delayMs);
    }
    const detected = detectLangFromBoc(buffer);
    const expected = expectedLang(row.compiler);
    results.push({
        code_hash_hex: row.code_hash_hex,
        compiler: row.compiler,
        expected,
        detected: detected.lang,
        ok: detected.lang === expected,
        reasons: detected.reasons,
        address: row.known_contract_address,
    });
}

const skipped = results.filter(result => "skipped" in result);
const mismatches = results.filter(result => !("skipped" in result) && !result.ok);
const summary = {
    checked: results.length,
    localBocs: results.length - skipped.length,
    skipped: skipped.length,
    ok: results.length - skipped.length - mismatches.length,
    mismatches: mismatches.length,
};

console.log(JSON.stringify({ summary, mismatches, skipped, results }, null, 2));

function expectedLang(value: Compiler) {
    if (value === "tact") {
        return "Tact";
    }
    if (value === "tolk") {
        return "Tolk";
    }
    if (value === "func" || value === "fift") {
        return "FunC";
    }
    return "unknown";
}

function readOption(name: string): string | undefined {
    const index = process.argv.indexOf(name);
    if (index === -1) {
        return undefined;
    }
    return process.argv[index + 1];
}

function codeHash(buffer: Buffer): string {
    try {
        const [root] = Cell.fromBoc(buffer);
        return root?.hash().toString("hex") ?? "empty BOC";
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

async function fetchCode(address: string): Promise<{ ok: true; buffer: Buffer; cached: false } | { ok: false; error: string }> {
    try {
        const url = new URL("https://toncenter.com/api/v2/getAddressInformation");
        url.searchParams.set("address", address);
        if (toncenterApiKey) {
            url.searchParams.set("api_key", toncenterApiKey);
        }
        const response = await fetch(url);
        const body = (await response.json()) as {
            ok?: boolean;
            result?: { code?: string };
            error?: string;
        };
        if (!body.ok || !body.result?.code) {
            return { ok: false, error: body.error ?? `HTTP ${response.status}` };
        }
        return { ok: true, buffer: Buffer.from(body.result.code, "base64"), cached: false };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

function sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
