#!/usr/bin/env node
/**
 * Checks the Courier API pages against openapi/courier-api.yaml.
 *
 *   node scripts/check-courier-examples.mjs --spec ../waysdrop-api-spec
 *
 * - every ```json block has a `contract: <name>` comment above it (an operationId,
 *   a schema, or "webhook <event>") and is valid against it
 * - every curl command calls a real route, with its headers, query and body
 * - every route, field, value, permission, error code and event named in
 *   `code` exists in the contract
 * - the route, limit, error and event tables are complete and right
 * - the webhook signature code passes the contract's test vectors in every
 *   language installed here
 * - links and headings exist, and the reference pages are up to date
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { deref, docs, loadContract, successOf } from "./courier-contract.mjs";

const { spec, file, contract, operations, Validator } = loadContract();
const schemas = contract.components.schemas;
const failures = [];
const fail = (page, message) => failures.push(`${page}: ${message}`);
const counts = { json: 0, curl: 0, names: 0, links: 0, vectors: 0 };

const list = (dir) =>
    fs
        .readdirSync(path.join(docs, dir))
        .filter((name) => name.endsWith(".mdx"))
        .map((name) => `${dir}/${name}`);
const guides = list("courier");
const pages = [...guides, ...list("api-reference/courier")];
const read = (page) => fs.readFileSync(path.join(docs, page), "utf8");

// ---------------------------------------------------------------- the words of the contract

const fields = new Set();
const values = new Set();
function collect(node) {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!node || typeof node !== "object") return;
    for (const name of Object.keys(node.properties ?? {})) fields.add(name);
    for (const value of node.enum ?? []) values.add(String(value));
    if (node.const !== undefined) values.add(String(node.const));
    if (node.in && node.name) fields.add(node.name);
    Object.values(node).forEach(collect);
}
collect(contract);
const webhookDir = path.join(spec, "schemas/webhooks/v2");
for (const event of Object.keys(contract.webhooks)) {
    collect(JSON.parse(fs.readFileSync(path.join(webhookDir, `${event}.v1.json`), "utf8")));
}
/** Names the contract gives only in its prose and its error examples. */
(function prose(node) {
    if (typeof node === "string") {
        for (const [, code] of node.matchAll(/`([^`\n]+)`/g)) {
            for (const word of code.split(/[.: ]+/)) (/^[A-Z]/.test(word) ? values : fields).add(word);
        }
    } else if (node && typeof node === "object") Object.values(node).forEach(prose);
})(contract);
for (const { value } of Object.values(contract.components.examples)) {
    for (const name of Object.keys(value?.details ?? {})) fields.add(name);
}
/** `arrive`, `accept`: the last part of a route. */
for (const op of operations.values()) fields.add(op.route.split("/").at(-1));
const events = new Set(Object.keys(contract.webhooks));
const errorCodes = schemas.CourierErrorCode.enum;
errorCodes.forEach((code) => values.add(code));
/** Names in the pages that are not the contract's: ours to set, or HTTP's. */
const OURS = new Set([
    "WAYSDROP_COURIER_KEY",
    "WAYSDROP_WEBHOOK_SECRET",
    "WAYSDROP_WEBHOOK_SECRET_PREVIOUS",
    "DROPOFF_ID",
    "HEIC",
    "now",
    "localhost",
    "curl",
    "message",
    "true",
    "false",
    "null",
    "https",
    "POST",
    "t",
    "express",
    "raw",
]);

// ---------------------------------------------------------------- JSON examples

function schemaOf(name) {
    const op = operations.get(name);
    if (op) return deref(contract, successOf(op)[1]).content["application/json"].schema;
    if (!schemas[name]) throw new Error(`no operation or schema "${name}"`);
    return { $ref: `#/components/schemas/${name}` };
}

function problemsOf(name, value) {
    const validator = new Validator();
    if (name.startsWith("webhook ")) {
        return validator.validate(value, path.join(webhookDir, `${name.slice(8)}.v1.json`), "");
    }
    validator.docs.set(file, { ...contract, "x-example": schemaOf(name) });
    return validator.validate(value, file, "/x-example");
}

const EXAMPLE = /(?:\{\/\* contract: (.+?) \*\/\}\n)?^```json[^\n]*\n([\s\S]*?)\n```/gm;
for (const page of pages) {
    for (const [, name, json] of read(page).matchAll(EXAMPLE)) {
        if (!name) {
            fail(page, `a json block without a contract comment: ${json.slice(0, 60)}`);
            continue;
        }
        counts.json += 1;
        try {
            const problems = problemsOf(name, JSON.parse(json));
            if (problems.length) fail(page, `${name}: ${problems.slice(0, 3).join("; ")}`);
        } catch (error) {
            fail(page, `${name}: ${error.message}`);
        }
    }
}

// ---------------------------------------------------------------- curl commands

const ID = "0193b2f4-0000-7000-8000-00000000a101";
const routes = [...operations.values()].map((op) => ({
    op,
    pattern: new RegExp(`^${op.route.replace(/\{\w+\}/g, "[^/]+")}$`),
}));
/** A fixed path wins over one with an id in it (`/riders/locations`). */
const routeFor = (method, route) => {
    const found = routes.filter((r) => r.op.method === method && r.pattern.test(route));
    return (found.find((r) => r.op.route === route) ?? found[0])?.op;
};

/** Unknown and missing fields of a body, at every depth. */
function bodyProblems(schema, value, at = "body") {
    const node = deref(contract, schema.anyOf?.find((s) => s.type !== "null") ?? schema);
    if (Array.isArray(value)) return value.flatMap((v, i) => bodyProblems(node.items, v, `${at}[${i}]`));
    if (!node.properties || !value || typeof value !== "object") return [];
    return [
        ...(node.required ?? []).filter((k) => !(k in value)).map((k) => `${at}.${k} is missing`),
        ...Object.entries(value).flatMap(([k, v]) =>
            node.properties[k] ? bodyProblems(node.properties[k], v, `${at}.${k}`) : [`${at}.${k} is not a field`],
        ),
    ];
}

function checkCurl(page, command) {
    counts.curl += 1;
    const url = command.match(/https:\/\/api\.waysdrop\.com([^\s"']*)/);
    if (!url) return fail(page, `curl without the API address: ${command.slice(0, 80)}`);
    const [route, query = ""] = url[1].replace(/\$[A-Z_]+/g, ID).split("?");
    const method = command.match(/-X (\w+)/)?.[1] ?? (/\s-F /.test(command) ? "POST" : "GET");
    const op = routeFor(method, route);
    if (!op) return fail(page, `no route ${method} ${route}`);
    const where = `${op.operationId}:`;
    const parameters = (op.parameters ?? []).map((p) => deref(contract, p));
    const inQuery = parameters.filter((p) => p.in === "query");
    const sent = query.split("&").filter(Boolean).map((pair) => pair.split("=")[0]);
    for (const name of sent) if (!inQuery.some((p) => p.name === name)) fail(page, `${where} no query "${name}"`);
    for (const p of inQuery) if (p.required && !sent.includes(p.name)) fail(page, `${where} needs "${p.name}"`);
    if (!command.includes('-H "api-key: ')) fail(page, `${where} no api-key header`);
    const needsKey = parameters.some((p) => p.name === "Idempotency-Key");
    if (needsKey !== command.includes('-H "Idempotency-Key: ')) {
        fail(page, `${where} ${needsKey ? "needs" : "takes no"} Idempotency-Key`);
    }
    const [type, media] = Object.entries(op.requestBody?.content ?? {})[0] ?? [];
    const json = command.match(/-d '([\s\S]*)'/)?.[1] ?? command.match(/-d "([\s\S]*)"$/)?.[1]?.replace(/\\"/g, '"');
    const form = [...command.matchAll(/-F (\w+)=(\S+)/g)].map(([, k, v]) => [k, v]);
    if (type === "application/json") {
        if (!json) return fail(page, `${where} no body`);
        const body = JSON.parse(json.replace(/\$[A-Z_]+/g, ID));
        const problems = [...bodyProblems(media.schema, body), ...problemsOfBody(media.schema, body)];
        for (const problem of problems) fail(page, `${where} ${problem}`);
    } else if (type) {
        for (const problem of bodyProblems(media.schema, Object.fromEntries(form))) fail(page, `${where} ${problem}`);
    } else if (json || form.length) {
        fail(page, `${where} takes no body`);
    }
}

function problemsOfBody(schema, body) {
    const validator = new Validator();
    validator.docs.set(file, { ...contract, "x-example": schema });
    return validator.validate(body, file, "/x-example");
}

for (const page of pages) {
    for (const [, block] of read(page).matchAll(/^```bash[^\n]*\n([\s\S]*?)\n```/gm)) {
        const joined = block.replace(/\s*\\\n\s*/g, " ");
        // A quoted body may run over several lines.
        const commands = joined.split(/\n(?=curl |export )/);
        for (const command of commands) {
            if (command.startsWith("curl ")) checkCurl(page, command.trim());
        }
    }
}

// ---------------------------------------------------------------- names in `code`

const paths = new Set([...operations.values()].map((op) => `${op.method} ${op.route}`));

function checkWord(page, word) {
    const known = () => (counts.names += 1);
    if (OURS.has(word)) return;
    if (/^[A-Z]+(_[A-Z0-9]+)*$/.test(word) && word.length > 2) {
        return values.has(word) ? known() : fail(page, `unknown value or code \`${word}\``);
    }
    if (/^(job|rider|vehicle)\.[a-z_]+$/.test(word)) {
        return events.has(word) ? known() : fail(page, `unknown event \`${word}\``);
    }
    if (/^[a-z]+:[a-z]+$/.test(word)) {
        return values.has(word) ? known() : fail(page, `unknown permission \`${word}\``);
    }
    if (/^[a-z][A-Za-z]*(\[\])?(\.[a-z][A-Za-z]*(\[\])?)*$/.test(word)) {
        const unknown = word
            .split(".")
            .map((part) => part.replace("[]", ""))
            .filter((part) => !fields.has(part) && !operations.has(part) && !values.has(part) && !OURS.has(part));
        return unknown.length ? fail(page, `unknown field \`${word}\``) : known();
    }
}

for (const page of guides) {
    const prose = read(page).replace(/^```[\s\S]*?^```/gm, "");
    for (const [, code] of prose.matchAll(/`([^`\n]+)`/g)) {
        const call = code.match(/^(GET|POST|PATCH|PUT|DELETE) (\/[^\s?]+)/);
        if (call) {
            if (!paths.has(`${call[1]} ${call[2]}`)) fail(page, `no route \`${code}\``);
            else counts.names += 1;
            continue;
        }
        // `"riderId": null`, `status: PENDING`, `liveAccess: APPROVED`
        for (const word of code.replace(/"/g, "").split(/: | = /)) checkWord(page, word);
    }
    if (/staging/i.test(read(page))) fail(page, "names the staging system");
}

// ---------------------------------------------------------------- complete tables

const overview = read("courier/overview.mdx");
const limits = read("courier/limits.mdx");
const times = (text, part) => text.split(part).length - 1;
for (const op of operations.values()) {
    const route = `\`${op.method} ${op.route}\``;
    if (times(overview, `| ${route} |`) !== 1) fail("courier/overview.mdx", `route table: ${route}`);
    const rider = op["x-rate-limit"].scope === "Per key and rider." ? " per rider" : "";
    if (!limits.includes(`| ${route} | ${op["x-rate-limit"].limit}${rider} |`)) {
        fail("courier/limits.mdx", `limit of ${route}`);
    }
    if (op["x-scope"] && !overview.split("\n").some((l) => l.includes(route) && l.includes(`\`${op["x-scope"]}\``))) {
        fail("courier/overview.mdx", `permission of ${route}`);
    }
}

const statusOf = Object.fromEntries(
    Object.values(contract.components.examples).flatMap(({ value }) =>
        value?.details?.code ? [[value.details.code, value.statusCode]] : [],
    ),
);
const errors = read("courier/errors.mdx");
for (const code of errorCodes) {
    const rows = [...errors.matchAll(new RegExp(`^\\| (\\d{3}) \\| \`${code}\` \\|`, "gm"))];
    if (rows.length !== 1) fail("courier/errors.mdx", `${code} is listed ${rows.length} times`);
    else if (Number(rows[0][1]) !== statusOf[code]) fail("courier/errors.mdx", `${code} is ${statusOf[code]}`);
}
for (const reason of [...schemas.RiderIneligibleReason.enum]) {
    if (!errors.includes(`| \`${reason}\` |`)) fail("courier/errors.mdx", `reason ${reason} is missing`);
}
for (const event of events) {
    if (!read("courier/events.mdx").includes(`contract: webhook ${event} `)) {
        fail("courier/events.mdx", `no example of ${event}`);
    }
}

// ---------------------------------------------------------------- the signature code

const { verification } = JSON.parse(fs.readFileSync(path.join(spec, "fixtures/webhooks/v2/signature.json"), "utf8"));
/** A good signature on a body that is not JSON passes: parsing comes after. */
const accepted = ["OK", "INVALID_JSON"];
/** Refused by the strict SDK helpers for the shape of the header; the signature itself is right. */
const mayAccept = ["non-ascii-header-byte", "header-over-1024-bytes"];

const webhooks = read("courier/webhooks.mdx");
const sample = (language) => webhooks.match(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)\\n\`\`\``, "m"))?.[1];
const input = JSON.stringify(verification);

const RUNNERS = {
    "javascript Node.js": {
        command: "node",
        files: (code) => ({
            "check.mjs": `${code}
const cases = JSON.parse((await import("node:fs")).readFileSync("cases.json", "utf8"));
console.log(cases.map((c) => (isFromWaysdrop(c.rawBody, c.header, c.secrets, c.now) ? "1" : "0")).join(""));
`,
        }),
        args: ["check.mjs"],
    },
    "python Python": {
        command: "python3",
        files: (code) => ({
            "check.py": `${code}

import json
cases = json.load(open("cases.json", encoding="utf-8"))
print("".join("1" if is_from_waysdrop(c["rawBody"].encode(), c["header"], c["secrets"], c["now"]) else "0" for c in cases))
`,
        }),
        args: ["check.py"],
    },
    "php PHP": {
        command: "php",
        files: (code) => ({
            "check.php": `${code}
foreach (json_decode(file_get_contents('cases.json'), true) as $c) {
    echo isFromWaysdrop($c['rawBody'], $c['header'], $c['secrets'], $c['now']) ? '1' : '0';
}
`,
        }),
        args: ["check.php"],
    },
    "go Go": {
        command: "go",
        files: (code) => ({
            "go.mod": "module check\n\ngo 1.21\n",
            "check/waysdrop.go": code,
            "main.go": `package main

import (
	"encoding/json"
	"fmt"
	"os"
	"time"

	waysdrop "check/check"
)

func main() {
	var cases []struct {
		RawBody string
		Header  string
		Secrets []string
		Now     int64
	}
	data, _ := os.ReadFile("cases.json")
	if err := json.Unmarshal(data, &cases); err != nil {
		panic(err)
	}
	for _, c := range cases {
		if waysdrop.IsFromWaysdrop([]byte(c.RawBody), c.Header, c.Secrets, time.Unix(c.Now, 0)) {
			fmt.Print("1")
		} else {
			fmt.Print("0")
		}
	}
}
`,
        }),
        args: ["run", "."],
    },
};

const skipped = [];
for (const [language, runner] of Object.entries(RUNNERS)) {
    const code = sample(language);
    if (!code) {
        fail("courier/webhooks.mdx", `no ${language} signature code`);
        continue;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "courier-signature-"));
    try {
        for (const [name, content] of Object.entries({ ...runner.files(code), "cases.json": input })) {
            fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
            fs.writeFileSync(path.join(dir, name), content);
        }
        const out = execFileSync(runner.command, runner.args, { cwd: dir, encoding: "utf8" }).trim();
        verification.forEach((test, i) => {
            counts.vectors += 1;
            const want = accepted.includes(test.expected);
            if ((out[i] === "1") !== want && !mayAccept.includes(test.name)) {
                fail("courier/webhooks.mdx", `${language}: ${test.name} should be ${want ? "accepted" : "refused"}`);
            }
        });
    } catch (error) {
        if (error.code === "ENOENT") skipped.push(language);
        else fail("courier/webhooks.mdx", `${language}: ${String(error.stderr || error.message).slice(0, 300)}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------- links and headings

const slug = (heading) =>
    heading.toLowerCase().replace(/[`*]/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");
const anchors = (page) => {
    const seen = new Map();
    return new Set(
        read(`${page}.mdx`)
            .replace(/^```[\s\S]*?^```/gm, "")
            .split("\n")
            .filter((line) => /^#{2,4} /.test(line))
            .map((line) => {
                const base = slug(line.replace(/^#+ /, ""));
                const before = seen.get(base) ?? 0;
                seen.set(base, before + 1);
                return before ? `${base}-${before}` : base;
            }),
    );
};
for (const page of pages) {
    for (const [, target, anchor] of read(page).matchAll(/(?:\]\(|href=")(\/[\w/-]+|(?=#))(?:#([\w-]+))?[)"]/g)) {
        counts.links += 1;
        const to = (target || `/${page.replace(/\.mdx$/, "")}`).slice(1);
        if (!fs.existsSync(path.join(docs, `${to}.mdx`))) fail(page, `no page /${to}`);
        else if (anchor && !anchors(to).has(anchor)) fail(page, `no heading /${to}#${anchor}`);
    }
}
const navigation = JSON.parse(read("mint.json")).navigation.flatMap((group) => group.pages);
for (const page of pages) {
    if (!navigation.includes(page.replace(/\.mdx$/, ""))) fail(page, "not in mint.json");
}

// ---------------------------------------------------------------- generated pages

try {
    execFileSync("node", [path.join(docs, "scripts/build-courier-reference.mjs"), "--spec", spec, "--check"], {
        stdio: ["ignore", "pipe", "pipe"],
    });
} catch (error) {
    fail("api-reference/courier", String(error.stderr).trim());
}

for (const failure of failures) console.error(failure);
console.log(
    `${counts.json} examples, ${counts.curl} curl calls, ${counts.names} names, ${counts.links} links and ` +
        `${counts.vectors} signature cases checked, ${failures.length} wrong` +
        (skipped.length ? ` (not installed, so not run: ${skipped.join(", ")})` : ""),
);
process.exitCode = failures.length || !counts.json || !counts.curl ? 1 : 0;
