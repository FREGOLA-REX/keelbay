import { describe, expect, it } from "vitest";
import { assertCoordinatorInvariant, resolveWakeTargets, roomMentions } from "./wake.js";

describe("resolveWakeTargets", () => {
  const base = {
    memberParticipantIds: ["lead", "builder", "reviewer"],
    senderParticipantId: "user",
    mentionParticipantIds: [] as string[],
    senderIsUser: true,
  };

  it("mentions always win", () => {
    const targets = resolveWakeTargets({
      ...base,
      mode: "coordinator",
      coordinatorParticipantId: "lead",
      mentionParticipantIds: ["reviewer", "builder"],
    });
    expect(targets).toEqual(["reviewer", "builder"]);
  });

  it("coordinator mode wakes only the lead for user room posts", () => {
    const targets = resolveWakeTargets({
      ...base,
      mode: "coordinator",
      coordinatorParticipantId: "lead",
    });
    expect(targets).toEqual(["lead"]);
  });

  it("coordinator does not wake self", () => {
    const targets = resolveWakeTargets({
      ...base,
      mode: "coordinator",
      coordinatorParticipantId: "lead",
      senderParticipantId: "lead",
      senderIsUser: false,
    });
    expect(targets).toEqual([]);
  });

  it("swarm without mentions records history only", () => {
    expect(
      resolveWakeTargets({
        ...base,
        mode: "swarm",
      }),
    ).toEqual([]);
  });

  it("manual never auto-wakes even with mentions", () => {
    expect(
      resolveWakeTargets({
        ...base,
        mode: "manual",
        mentionParticipantIds: ["builder"],
      }),
    ).toEqual([]);
  });

  it("ignores mentions outside active members", () => {
    expect(
      resolveWakeTargets({
        ...base,
        mode: "swarm",
        mentionParticipantIds: ["ghost"],
      }),
    ).toEqual([]);
  });
});

describe("assertCoordinatorInvariant", () => {
  it("requires active coordinator in coordinator mode", () => {
    const bad = assertCoordinatorInvariant(
      { wakeMode: "coordinator", coordinatorParticipantId: "lead" },
      [
        {
          conversationId: "r1",
          participantId: "lead",
          permissions: ["read", "write"],
          historyScope: "full",
          joinedAt: "t0",
          leftAt: "t1",
        },
      ],
    );
    expect(bad.ok).toBe(false);

    const good = assertCoordinatorInvariant(
      { wakeMode: "coordinator", coordinatorParticipantId: "lead" },
      [
        {
          conversationId: "r1",
          participantId: "lead",
          permissions: ["read", "write"],
          historyScope: "full",
          joinedAt: "t0",
        },
      ],
    );
    expect(good.ok).toBe(true);
  });

  it("swarm does not require coordinator", () => {
    expect(
      assertCoordinatorInvariant({ wakeMode: "swarm" }, []).ok,
    ).toBe(true);
  });
});

describe("roomMentions", () => {
  const aliases = (text: string) => roomMentions(text).map((m) => m.alias);
  it("recognizes CJK boundaries and preserves complete aliases and offsets", () => {
    const text = "核对。@first-2 生成，@review_a复核（@lead）";
    const expected = ["first-2", "review_a", "lead"];
    expect(aliases(text)).toEqual(expected);
    for (const { alias, index } of roomMentions(text)) expect(text.slice(index, index + alias.length + 1)).toBe("@" + alias);
    expect(aliases("@ @xy")).toEqual(["xy"]);
    expect(roomMentions("找@", true)).toEqual([{ alias: "", index: 1 }]);
  });
  it("does not route email, URL paths, escaped names or literal examples", () => {
    expect(aliases("qa@lead.example https://host/@builder \\@quoted `@lead` @reviewer")).toEqual(["reviewer"]);
    expect(aliases("```sh\n@lead `example`\n```\n@builder\n~~~\n@lead\n~~~")).toEqual(["builder"]);
    expect(roomMentions("Example: `@lea", true)).toEqual([]);
    expect(roomMentions("qa@lea", true)).toEqual([]);
  });
});
