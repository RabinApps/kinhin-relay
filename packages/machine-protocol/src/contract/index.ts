/**
 * The machine contract: everything a machine client (the kinhin-relay CLI or Kinhin) needs to
 * talk to Kinhin Relay, as one OpenAPI 3.1 document. The API serves it at /api/openapi.json, and
 * `machine-contract.json` beside this file is the copy clients vendor and generate code from.
 *
 * `info.x-clients` names the client versions this Relay supports: a client older than `min`
 * should ask to be updated and stop taking jobs; one newer than `max` falls back to the newest
 * protocol both sides speak. `info.x-protocols` lists the machine socket protocol versions served.
 */
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OpenApi } from "effect/http-api";
import { PROTOCOL_VERSION } from "../messages.ts";
import { MachineHttpApi } from "./http.ts";
import { SOCKET_PROTOCOL, socketSchemas } from "./socket.ts";

/** The client versions this Relay supports, by client name. */
export const SUPPORTED_CLIENTS = {
  kinhin: { min: "0.0.0", max: "1.x" },
  "kinhin-relay": { min: "0.1.0", max: "1.x" },
} as const;

/** The machine socket protocol versions this Relay speaks, newest last. */
export const SERVED_PROTOCOLS = [PROTOCOL_VERSION, SOCKET_PROTOCOL] as const;

type Json = typeof Schema.Json.Type;

const asObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

// An error answer's status varies with its code, so errors are each operation's default response.
function defaultErrors(responses: Json): Json {
  function renamed(entries: Record<string, Json>) {
    return Object.fromEntries(
      Object.entries(entries).map(([status, response]) => [
        Match.value(status).pipe(
          Match.when("500", () => "default"),
          Match.orElse(() => status),
        ),
        response,
      ]),
    );
  }

  return Option.match(asObject(responses), { onNone: () => responses, onSome: renamed });
}

// Clients must ignore fields they don't know, so the document allows them everywhere.
function tolerant(key: string, value: Json): Json {
  return Match.value({ key, value }).pipe(
    Match.when({ key: "additionalProperties", value: false }, () => true),
    Match.when({ key: "responses" }, () => defaultErrors(value)),
    Match.orElse(() => value),
  );
}

// The socket's frames as JSON Schema, referring to each other where OpenAPI keeps schemas.
function socketComponents(): Record<string, Json> {
  const { definitions } = Schema.toJsonSchemaDocument(socketSchemas);
  const json = JSON.stringify(definitions).replaceAll('"#/$defs/', '"#/components/schemas/');

  // SAFETY: the definitions just serialized, with only their $ref prefixes changed.
  return JSON.parse(json);
}

/** The machine contract as one OpenAPI document. */
export function machineContract() {
  const generated = JSON.stringify(OpenApi.fromApi(MachineHttpApi), tolerant);
  // SAFETY: the same document, with `additionalProperties` opened and error
  // statuses renamed, so it keeps the OpenAPISpec shape.
  const spec: OpenApi.OpenAPISpec = JSON.parse(generated);

  return {
    ...spec,
    components: {
      ...spec.components,
      schemas: { ...spec.components.schemas, ...socketComponents() },
    },
    info: {
      ...spec.info,
      version: `${PROTOCOL_VERSION}.0.0`,
      "x-clients": SUPPORTED_CLIENTS,
      "x-protocols": SERVED_PROTOCOLS,
    },
  };
}

export * from "./http.ts";

export * from "./settings.ts";

export * from "./sharing.ts";

export * from "./socket.ts";
