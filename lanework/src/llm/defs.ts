// The assistant's tools as the model sees them. Pure data: the host's server imports this, the browser runs them
// (./tools.ts).
import type { ToolDef } from "./protocol";

const str = { type: "string" };
const int = { type: "integer" };
const num = { type: "number" };
const ways = { type: "array", items: int, minItems: 1, maxItems: 60, description: "OSM way ids" };

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "list_issues",
    description: "The problems Lanework found in the roads, most serious first. Each line: id | level | kind | way | other way | where | what. A line ending in [fix: ...] has a safe fix for apply_fix.",
    input_schema: {
      type: "object",
      properties: {
        area: { type: "string", enum: ["view", "loaded"], description: "view (default): what is on screen. loaded: every road loaded around it." },
        kind: { type: "string", enum: ["crossing", "tags", "clearance", "grade", "level", "lanes"] },
        limit: { type: "integer", minimum: 1, maximum: 120, description: "default 40" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "find_roads",
    description: "Roads in the area by name, ref or class. Each line: way id | name | highway | lanes | oneway | level | length.",
    input_schema: {
      type: "object",
      properties: {
        name: { ...str, description: "part of the name or the ref, any case" },
        highway: { ...str, description: "an OSM highway value, e.g. motorway_link" },
        area: { type: "string", enum: ["view", "loaded"] },
        limit: { type: "integer", minimum: 1, maximum: 80 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_road",
    description: "Everything about one way: its tags, the lanes Lanework draws from them, its length and height profile, the roads it meets, the roads it crosses without meeting and the room between them, and its problems.",
    input_schema: { type: "object", properties: { way: int }, required: ["way"], additionalProperties: false },
  },
  {
    name: "edit_tags",
    description: "Set and remove tags on one or more ways, as one step in the editor's history. Answers with the tags after the edit and any problems the ways still have.",
    input_schema: {
      type: "object",
      properties: {
        ways,
        set: { type: "object", additionalProperties: str, description: "tags to set, e.g. {\"layer\": \"1\", \"bridge\": \"yes\"}" },
        remove: { type: "array", items: str, description: "tag keys to remove" },
        label: { ...str, description: "what this step is, for the history list: a few words, e.g. \"Bridge over Canal Street\"" },
      },
      required: ["ways", "label"],
      additionalProperties: false,
    },
  },
  {
    name: "apply_fix",
    description: "Apply the safe fix of problems from list_issues (only those listed with [fix: ...]), as one step.",
    input_schema: { type: "object", properties: { ids: { type: "array", items: str, minItems: 1, maxItems: 200, description: "issue ids" } }, required: ["ids"], additionalProperties: false },
  },
  {
    name: "set_height",
    description: "Pin a point of a road at a height above the street (metres). Give where as metres along the way from its start, or as the id of another way it crosses (the pin goes at the crossing). The road and what is connected follow at 5 %.",
    input_schema: {
      type: "object",
      properties: { way: int, at_m: { ...num, minimum: 0 }, at_crossing_with: int, z: { ...num, minimum: 0, maximum: 90 } },
      required: ["way", "z"],
      additionalProperties: false,
    },
  },
  {
    name: "remove_heights",
    description: "Remove every height pin on a way.",
    input_schema: { type: "object", properties: { way: int }, required: ["way"], additionalProperties: false },
  },
  {
    name: "show",
    description: "Select ways in the editor and move the camera to them, so the user sees what you mean.",
    input_schema: { type: "object", properties: { ways }, required: ["ways"], additionalProperties: false },
  },
];
