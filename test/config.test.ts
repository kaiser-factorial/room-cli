import { describe, expect, it } from "vitest";
import { applyRoomFile, ConfigError, defaultRoster, parseRoster, pickSeats, profileOverrides, readProfiles, readSkillPins, skillPinOverrides } from "../src/config.js";
import { defaultSkillPins } from "../src/skill-pins.js";
import { defaultProfile } from "../src/profiles.js";
import { EXIT, worst } from "../src/exit-codes.js";

describe("parseRoster", () => {
  it("scopes skill pins by seat, validates selectors and supports explicit clears", () => {
    const seats = parseRoster('[[seats]]\nname="a"\ncommand="x"\nskillPins=["topic:design"]\n[[seats]]\nname="b"\ncommand="x"', "test");
    const file = { skillPins: readSkillPins({ a: ["topic:writing"], b: ["demo"], other: ["pdf"] }, "test") };
    expect(defaultSkillPins(seats[0], {})).toEqual(["topic:design"]);
    expect(defaultSkillPins(seats[0], { skillPins: { a: [] } })).toEqual([]);
    expect(applyRoomFile(seats, file)[0].skillPins).toEqual(["topic:writing"]);
    expect(skillPinOverrides(seats, ["a=topic:game/audio", "a=game/audio/preview", "a=game/audio/preview"], file))
      .toEqual({ a: ["topic:game/audio", "game/audio/preview"], b: ["demo"] });
    expect(skillPinOverrides(seats, ["a="], file)).toEqual({ a: [], b: ["demo"] });
    for (const bad of ["no-seat", "other=pdf", "a=topic:", "a=topic:Upper", "a=../path", "a=/outside", "a=feed\nme", "a=two words"])
      expect(() => skillPinOverrides(seats, [bad])).toThrow(ConfigError);
    expect(() => readSkillPins({ a: "pdf" }, "test")).toThrow(/skillPins.a/);
    expect(() => readSkillPins({ a: ["a", "b", "c", "d", "e", "f"] }, "test")).toThrow(/up to 5/);
  });

  it("validates startup choices and prioritizes specific seats within each layer", () => {
    const seats = parseRoster('[[seats]]\nname="a"\ncommand="x"\nprofile="review"\n[[seats]]\nname="b"\ncommand="x"', "test");
    expect(defaultProfile(seats[0], { profile: "discussion" })).toBe("review");
    expect(defaultProfile(seats[1], {})).toBe("coding");
    expect(defaultProfile(seats[0], { profiles: { a: "discussion" } })).toBe("discussion");
    const file = readProfiles({ profile: "discussion", profiles: { b: "coding" } }, "test");
    expect(applyRoomFile(seats, file).map(s => s.profile)).toEqual(["discussion", "coding"]);
    expect(profileOverrides(seats, ["a=review"], file)).toEqual({ a: "review", b: "coding" });
    expect(profileOverrides(seats, ["a=discussion", "review"], file)).toEqual({ a: "discussion", b: "review" });
    expect(() => profileOverrides(seats, ["c=review"])).toThrow(/no seat/);
    expect(() => profileOverrides(seats, ["a=oops"])).toThrow(/coding, review, discussion/);
    expect(() => readProfiles({ profiles: { a: "typo" } }, "test")).toThrow(/profiles.a/);
    expect(() => parseRoster('[[seats]]\nname="a"\ncommand="x"\nprofile=1', "test")).toThrow(/profile/);
  });

  it("parses seats with args and env", () => {
    const seats = parseRoster(
      `[[seats]]
name = "grok"
command = "grok"
args = ["agent", "stdio"]

[seats.env]
GROK_HOME = "/tmp/x"

[[seats]]
name = "pool"
adapter = "acp"
command = "pool"
args = ["acp", "--sandbox", "disabled"]
role = "critic"
`,
      "test",
    );
    expect(seats.map((s) => s.name)).toEqual(["grok", "pool"]);
    expect(seats[0].adapter).toBe("acp");
    expect(seats[0].env).toEqual({ GROK_HOME: "/tmp/x" });
    expect(seats[1].args).toEqual(["acp", "--sandbox", "disabled"]);
    expect(seats[1].role).toBe("critic");
  });

  it("rejects duplicate names, bad adapters, and missing commands", () => {
    expect(() => parseRoster(`[[seats]]\nname="a"\ncommand="x"\n[[seats]]\nname="a"\ncommand="y"\n`, "t")).toThrow(
      ConfigError,
    );
    expect(() => parseRoster(`[[seats]]\nname="a"\ncommand="x"\nadapter="ssh"\n`, "t")).toThrow(/adapter/);
    expect(() => parseRoster(`[[seats]]\nname="a"\n`, "t")).toThrow(/command/);
    expect(() => parseRoster(`title = "no seats"\n`, "t")).toThrow(/seats/);
    expect(() => parseRoster(`this is not toml = = =`, "t")).toThrow(ConfigError);
  });
});

describe("pickSeats", () => {
  it("returns the whole roster when no names are given, else the named seats in order", () => {
    const roster = defaultRoster();
    expect(pickSeats(roster, []).length).toBe(roster.seats.length);
    expect(pickSeats(roster, ["pool", "claude"]).map((s) => s.name)).toEqual(["pool", "claude"]);
  });

  it("names unknown seats and lists the roster", () => {
    expect(() => pickSeats(defaultRoster(), ["gemini"])).toThrow(/unknown seat "gemini".*claude/);
  });
});

describe("exit codes", () => {
  it("reports the worst decade", () => {
    expect(worst([])).toBe(EXIT.OK);
    expect(worst([EXIT.OK, EXIT.SEAT_START, EXIT.AUTH])).toBe(EXIT.AUTH);
    expect(worst([EXIT.PERMISSIONS, EXIT.CONFIG])).toBe(EXIT.PERMISSIONS);
  });
});
