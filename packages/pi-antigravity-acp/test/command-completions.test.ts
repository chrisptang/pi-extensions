import { describe, expect, it } from "vitest";

import { completeAntigravityArguments } from "../src/command-completions.js";
import { isPermissionMode, isToolActivityMode } from "../src/config.js";

describe("Antigravity command argument completion", () => {
	it("suggests canonical commands with descriptions, not redundant aliases", () => {
		const items = completeAntigravityArguments("")!;
		expect(items.map(({ value }) => value)).toEqual([
			"setup",
			"doctor",
			"quota",
			"logout",
			"permissions",
			"tool-activity",
			"tools",
		]);
		expect(items.every((item) => "description" in item && item.description)).toBe(true);
	});

	it("filters partial commands and normalizes leading whitespace", () => {
		expect(completeAntigravityArguments("do")?.map(({ value }) => value)).toEqual(["doctor"]);
		expect(completeAntigravityArguments("  quo")?.map(({ value }) => value)).toEqual(["quota"]);
	});

	it.each([
		[
			"permissions ",
			["permissions default", "permissions auto-edit", "permissions auto", "permissions yolo"],
		],
		["tool-activity ", ["tool-activity off", "tool-activity compact", "tool-activity full"]],
		["tools ", ["tools pi-only", "tools all"]],
		["doctor ", ["doctor --verbose"]],
		["permissions a", ["permissions auto-edit", "permissions auto"]],
		["tool-activity f", ["tool-activity full"]],
		["tools p", ["tools pi-only"]],
		["doctor --v", ["doctor --verbose"]],
		["  permissions   a", ["permissions auto-edit", "permissions auto"]],
	])("completes %j with full replacement arguments", (prefix, expected) => {
		expect(completeAntigravityArguments(prefix)?.map(({ value }) => value)).toEqual(expected);
	});

	it("only offers settings accepted by the configuration validators", () => {
		for (const [command, validate] of [
			["permissions", (value: string) => isPermissionMode(value.replaceAll("-", "_"))],
			["tool-activity", isToolActivityMode],
		] as const) {
			for (const { value } of completeAntigravityArguments(`${command} `)!) {
				expect(validate(value.split(" ")[1]!)).toBe(true);
			}
		}
	});

	it.each([
		"unknown",
		"unknown ",
		"setup ",
		"quota ",
		"update ",
		"status ",
		"permissions nope",
		"permissions yolo ",
		"doctor --verbose ",
		"doctor --verbose extra",
	])("returns null for unsupported input %j", (prefix) => {
		expect(completeAntigravityArguments(prefix)).toBeNull();
	});
});
