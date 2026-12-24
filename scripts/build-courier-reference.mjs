#!/usr/bin/env node
/**
 * Builds the Courier API reference pages (api-reference/courier/*.mdx) from
 * openapi/courier-api.yaml, so a route, field, type or limit is never typed by
 * hand. Run it after the contract changes:
 *
 *   node scripts/build-courier-reference.mjs --spec ../waysdrop-api-spec
 *
 * With --check it writes nothing and fails when a page is out of date.
 */
import fs from "node:fs";
import path from "node:path";
import { deref, docs, loadContract, successOf } from "./courier-contract.mjs";

const { contract, operations } = loadContract();
const schemas = contract.components.schemas;
const BASE = "https://api.waysdrop.com";

const PAGES = [
    ["account", "Account", "Check your key"],
    ["jobs", "Jobs", "Requests, jobs and who rides"],
    ["stops", "Stops", "Running a job: stops, pickup codes and proofs"],
    ["riders", "Riders", "Riders, invitations and positions"],
    ["vehicles", "Vehicles", "Vehicles, types and photos"],
    ["practice", "Practice", "Made-up jobs for test keys"],
];

/** MDX reads `{` and `<` in prose as code: escape them outside code. */
function mdx(text) {
    return text
        .split(/(```[\s\S]*?```|`[^`\n]*`)/)
        .map((part, i) => (i % 2 ? part : part.replace(/[{}]/g, "\\$&").replace(/</g, "&lt;")))
        .join("");
}
const cell = (text) => mdx(String(text ?? "").replace(/\s*\n\s*/g, " ").trim()).replace(/\|/g, "\\|");
const anchorOf = (name) => name.toLowerCase();
const objectLink = (name) => `[${name}](/api-reference/courier/objects#${anchorOf(name)})`;
const nameOf = (ref) => ref.split("/").pop();

/** The type of one field, linking to named objects. */
function typeOf(schema) {
    if (schema.$ref?.startsWith("#/components/schemas/")) return objectLink(nameOf(schema.$ref));
    if (schema.$ref) return "event envelope ([Events](/courier/events))";
    if (schema.anyOf) return schema.anyOf.map((s) => (s.type === "null" ? "null" : typeOf(s))).join(" or ");
    if (schema.oneOf) return schema.oneOf.map(typeOf).join(" or ");
    if (schema.const !== undefined) return `always \`${JSON.stringify(schema.const)}\``;
    const types = [schema.type ?? "object"].flat();
    const named = types.map((type) => {
        if (type === "array") return `array of ${typeOf(schema.items ?? {})}`;
        if (type === "string" && schema.enum) return schema.enum.map((v) => `\`${v}\``).join(", ");
        if (type === "string" && schema.format) return `string (${schema.format})`;
        return type;
    });
    return named.join(" or ");
}

/** The limits the description does not already say, as one sentence. */
function limitsOf(schema, said = "") {
    const s = schema.anyOf?.find((x) => x.type !== "null") ?? schema;
    const out = [];
    if (s.minLength !== undefined && s.maxLength !== undefined) out.push(`${s.minLength} to ${s.maxLength} characters`);
    else if (s.maxLength !== undefined) out.push(`up to ${s.maxLength} characters`);
    if (s.minimum !== undefined && s.maximum !== undefined) out.push(`${s.minimum} to ${s.maximum}`);
    else if (s.minimum !== undefined) out.push(`at least ${s.minimum}`);
    else if (s.maximum !== undefined) out.push(`at most ${s.maximum}`);
    if (s.minItems !== undefined && s.maxItems !== undefined) out.push(`${s.minItems} to ${s.maxItems} items`);
    else if (s.maxItems !== undefined) out.push(`up to ${s.maxItems} items`);
    if (s.uniqueItems) out.push("no repeats");
    if (s.pattern) out.push(`pattern \`${s.pattern}\``);
    if (s.default !== undefined) out.push(`default \`${s.default}\``);
    const unsaid = out.filter((limit) => !said.toLowerCase().replace(/`/g, "").includes(limit.replace(/`/g, "").toLowerCase()));
    const sentence = unsaid.join(", ");
    return sentence && sentence[0].toUpperCase() + sentence.slice(1) + ".";
}

/** A description and the limits, each ending in a full stop. */
function aboutOf(description, schema) {
    const text = String(description ?? "").trim();
    const ended = text && !/[.:!?]$/.test(text) ? `${text}.` : text;
    return [ended, limitsOf(schema, text)].filter(Boolean).join(" ");
}

/** The properties of an object, also through `allOf`. */
function propertiesOf(schema) {
    const parts = schema.allOf ? schema.allOf.map((s) => deref(contract, s)) : [schema];
    return {
        properties: Object.assign({}, ...parts.map((p) => p.properties)),
        required: parts.flatMap((p) => p.required ?? []),
    };
}

/** A row per field; an object written in place gets its fields as `a.b`. */
function fieldRows(schema, prefix = "") {
    const { properties, required } = propertiesOf(schema);
    return Object.entries(properties).flatMap(([field, value]) => {
        const name = `${prefix}${field}`;
        const items = value.items?.properties ? value.items : null;
        const inline = value.properties ? value : items;
        const about = aboutOf(value.description ?? (value.$ref && deref(contract, value)?.description), value);
        const type = items ? "array of objects" : typeOf(value);
        const row = `| \`${name}\` | ${cell(type)} | ${required.includes(field) ? "Yes" : "No"} | ${cell(about)} |`;
        return inline ? [row, ...fieldRows(inline, `${name}${items ? "[]" : ""}.`)] : [row];
    });
}

const table = (rows, second = "Always there") =>
    [`| Field | Type | ${second} | Description |`, "| --- | --- | --- | --- |", ...rows].join("\n");

const example = (name, value) => `{/* contract: ${name} */}\n\`\`\`json\n${JSON.stringify(value, null, 4)}\n\`\`\``;

function curlOf(op, parameters, body, bodyType) {
    let route = op.route;
    const query = [];
    for (const p of parameters) {
        if (p.in === "path") route = route.replace(`{${p.name}}`, p.schema.example);
        if (p.in === "query" && p.required) query.push(`${p.name}=${p.schema.example}`);
    }
    const url = `${BASE}${route}${query.length ? `?${query.join("&")}` : ""}`;
    const lines = [`curl ${op.method === "GET" ? "" : `-X ${op.method} `}"${url}"`, '  -H "api-key: $WAYSDROP_COURIER_KEY"'];
    if (parameters.some((p) => p.name === "Idempotency-Key")) lines.push('  -H "Idempotency-Key: $(uuidgen)"');
    if (bodyType === "application/json") {
        lines.push('  -H "Content-Type: application/json"', `  -d '${JSON.stringify(body)}'`);
    } else if (bodyType) {
        for (const [field, value] of Object.entries(body)) {
            lines.push(`  -F ${field}=${field === "file" ? "@photo.jpg" : value}`);
        }
    }
    return `\`\`\`bash cURL\n${lines.join(" \\\n")}\n\`\`\``;
}

function operationSection(op) {
    const parameters = (op.parameters ?? []).map((p) => deref(contract, p));
    const [bodyType, media] = Object.entries(op.requestBody?.content ?? {})[0] ?? [];
    const [status, response] = successOf(op);
    const answer = deref(contract, response).content["application/json"];
    const data = answer.schema.allOf.at(-1).properties.data;
    const limit = op["x-rate-limit"];
    const per = limit.scope === "Per key and rider." ? "per key and rider" : "per key";
    const facts = [
        `**\`${op.method} ${op.route}\`** · operation \`${op.operationId}\``,
        "",
        "| Permission | Limit | Needs |",
        "| --- | --- | --- |",
        `| ${op["x-scope"] ? `\`${op["x-scope"]}\`` : "Any key"} | ${limit.limit} a minute ${per} | ${
            [
                parameters.some((p) => p.name === "Idempotency-Key") && "`Idempotency-Key` header",
                op.tags[0] === "Practice" && "a test key",
            ]
                .filter(Boolean)
                .join(", ") || "nothing more"
        } |`,
    ];
    const sections = [`## ${op.summary}`, facts.join("\n")];
    sections.push(
        mdx(op.description.trim())
            .replace(/^#{1,3} /gm, "#### ")
            .replace(/in "Errors" at the top/g, "in [Errors](/courier/errors)"),
    );

    const inUrl = parameters.filter((p) => p.in !== "header");
    if (inUrl.length) {
        sections.push(
            "**Path and query**",
            table(
                inUrl.map(
                    (p) =>
                        `| \`${p.name}\` | ${cell(typeOf(p.schema))} | ${p.required ? "Yes" : "No"} | ${cell(
                            aboutOf(p.description, p.schema),
                        )} |`,
                ),
                "Required",
            ),
        );
    }
    if (media) {
        const schema = deref(contract, media.schema);
        sections.push(`**Body** (\`${bodyType}\`)`, table(fieldRows(schema), "Required"));
    }
    sections.push("**Example**", curlOf(op, parameters, media?.example, bodyType));

    sections.push(`**Answer** \`${status}\``, `\`data\` is ${typeOf(data)}.`, example(op.operationId, answer.example));
    return sections.join("\n\n");
}

function operationPage([slug, tag, description]) {
    const ops = [...operations.values()].filter((op) => op.tags[0] === tag);
    // The first paragraph may only repeat the page's description.
    const intro = contract.tags
        .find((t) => t.name === tag)
        .description.trim()
        .replace(`${description}.`, "")
        .trim();
    const index = [
        "| Route | What it does |",
        "| --- | --- |",
        ...ops.map((op) => `| \`${op.method} ${op.route}\` | [${op.summary}](#${slugOf(op.summary)}) |`),
    ].join("\n");
    return [
        `---\ntitle: "Courier API: ${tag}"\ndescription: "${description}"\n---`,
        GENERATED,
        ...(intro ? [mdx(intro)] : []),
        "Base address `https://api.waysdrop.com`. Send your courier key in the `api-key` header. Every answer is `{ \"success\": true, \"message\", \"data\" }`; errors are in [Why did I get this error?](/courier/errors).",
        index,
        ...ops.map(operationSection),
        "",
    ].join("\n\n");
}

/** Every named schema reachable from `node`. */
function reach(node, seen) {
    if (Array.isArray(node)) node.forEach((child) => reach(child, seen));
    else if (node && typeof node === "object") {
        const name = node.$ref?.startsWith("#/components/schemas/") ? nameOf(node.$ref) : null;
        if (name && !seen.has(name)) {
            seen.add(name);
            reach(schemas[name], seen);
        }
        Object.values(node).forEach((child) => reach(child, seen));
    }
    return seen;
}

/** Objects of answers, and the named parts of request bodies. */
function namedObjects() {
    const roots = [];
    for (const op of operations.values()) {
        const media = Object.values(op.requestBody?.content ?? {})[0];
        if (media) roots.push(Object.values(deref(contract, media.schema).properties ?? {}));
        const [, response] = successOf(op);
        roots.push(deref(contract, response).content["application/json"].schema.allOf.at(-1));
    }
    return [...reach(roots, new Set())].sort();
}

function objectSection(name) {
    const schema = schemas[name];
    const out = [`## ${name}`];
    if (schema.description) out.push(mdx(schema.description.trim()));
    if (schema.oneOf) out.push(`One of: ${schema.oneOf.map(typeOf).join(" or ")}.`);
    else if (schema.enum && !schema.description?.includes("\n- `")) out.push(schema.enum.map((v) => `- \`${v}\``).join("\n"));
    else if (schema.properties || schema.allOf) out.push(table(fieldRows(schema)));
    return out.join("\n\n");
}

const objectsPage = () =>
    [
        '---\ntitle: "Courier API: objects"\ndescription: "Every object and list of values in Courier API answers"\n---',
        GENERATED,
        "Fields marked **Yes** under \"Always there\" are in every answer, even when their value is `null`. New fields and values can appear: ignore what you do not know.",
        ...namedObjects().map(objectSection),
        "",
    ].join("\n\n");

function slugOf(heading) {
    return heading.toLowerCase().replace(/[`*]/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");
}

const GENERATED =
    "{/* Built from openapi/courier-api.yaml by scripts/build-courier-reference.mjs. Do not edit by hand. */}";

const pages = [
    ...PAGES.map((page) => [`${page[0]}.mdx`, operationPage(page)]),
    ["objects.mdx", objectsPage()],
];
const dir = path.join(docs, "api-reference/courier");
const check = process.argv.includes("--check");
if (!check) fs.mkdirSync(dir, { recursive: true });
let stale = 0;
for (const [name, text] of pages) {
    const file = path.join(dir, name);
    if (!check) fs.writeFileSync(file, text);
    else if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) {
        stale += 1;
        console.error(`out of date: api-reference/courier/${name}`);
    }
}
console.log(check ? `${pages.length} reference pages compared, ${stale} out of date` : `${pages.length} pages written`);
process.exitCode = stale ? 1 : 0;
