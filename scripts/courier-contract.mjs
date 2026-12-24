/**
 * The courier contract of waysdrop-api-spec, for the reference builder and the
 * checker: parsed with that repo's own zero-dependency YAML and schema tools.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const docs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function loadContract() {
    const at = process.argv.indexOf("--spec");
    const spec = path.resolve(at > 0 ? process.argv[at + 1] : path.join(docs, "../waysdrop-api-spec"));
    const require = createRequire(path.join(spec, "scripts/x.js"));
    const { parse } = require("./lib/yaml.js");
    const { Validator } = require("./lib/jsonschema.js");
    const file = path.join(spec, "openapi/courier-api.yaml");
    const contract = parse(fs.readFileSync(file, "utf8"));
    const operations = new Map(
        Object.entries(contract.paths).flatMap(([route, methods]) =>
            Object.entries(methods).flatMap(([method, op]) =>
                op?.operationId ? [[op.operationId, { ...op, route, method: method.toUpperCase() }]] : [],
            ),
        ),
    );
    return { spec, file, contract, operations, Validator };
}

/** `#/components/x/Name` in the contract, or the value itself. */
export const deref = (contract, node) =>
    node?.$ref?.startsWith("#/")
        ? node.$ref.slice(2).split("/").reduce((value, key) => value[key], contract)
        : node;

export const successOf = (op) => Object.entries(op.responses).find(([status]) => status.startsWith("2"));
