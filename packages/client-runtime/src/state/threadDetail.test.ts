import {
  EnvironmentId,
  EventId,
  MessageId,
  RunId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  getProjectionArrayReplacementIndex,
} from "./orchestrationV2Projection.ts";
import { createEnvironmentThreadDetailAtoms, sameThreadStructure } from "./threadDetail.ts";
import { mergeOlderHistoryIntoProjection } from "./threadHistoryMerge.ts";
import { createQuestionHistoryProjector } from "./threadRequests.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");

type VisibleRow = OrchestrationV2ThreadProjection["visibleTurnItems"][number];

const assistant: OrchestrationV2TurnItem = {
  id: TurnItemId.make("item-assistant"),
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
  type: "assistant_message",
  messageId: MessageId.make("message-assistant"),
  text: "Hel",
  streaming: true,
};

function withItem(item: OrchestrationV2TurnItem, updatedAt = v2Now) {
  return {
    ...v2Projection,
    turnItems: [item],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
        item,
      },
    ],
    updatedAt,
  };
}

describe("sameThreadStructure", () => {
  const before = withItem(assistant);

  it("holds through streamed text", () => {
    const next = withItem({ ...assistant, text: "Hello", updatedAt: later }, later);
    expect(sameThreadStructure(before, next)).toBe(true);
  });

  it("sees the item finish streaming", () => {
    const next = withItem({ ...assistant, text: "Hello", streaming: false, status: "completed" });
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("sees a new item", () => {
    const next = { ...before, turnItems: [assistant, { ...assistant, id: TurnItemId.make("b") }] };
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("sees other fields change on a streaming item", () => {
    const next = withItem({ ...assistant, text: "Hello", title: "Answer" });
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("holds through a visit mark", () => {
    const thread = { ...before.thread, lastVisitedAt: later, updatedAt: later };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(true);
  });

  it("sees other thread changes", () => {
    const thread = { ...before.thread, title: "Renamed" };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(false);
  });

  it("sees changes outside the turn items", () => {
    expect(sameThreadStructure(before, { ...before, runs: [] })).toBe(false);
  });
});

describe("lastVisitedAtAtom", () => {
  it("follows a visit mark the quiet thread holds through", () => {
    const projection = withItem(assistant);
    const state = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => state);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId };
    const registry = AtomRegistry.make();
    const unmountQuiet = registry.mount(details.quietThreadAtom(ref));
    const unmountVisit = registry.mount(details.lastVisitedAtAtom(ref));
    const quietBefore = registry.get(details.quietThreadAtom(ref));

    const visited = { ...projection, thread: { ...projection.thread, lastVisitedAt: later } };
    registry.set(
      state,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(visited) }),
    );

    expect(registry.get(details.quietThreadAtom(ref))).toBe(quietBefore);
    expect(registry.get(details.lastVisitedAtAtom(ref))).toBe(later);
    unmountQuiet();
    unmountVisit();
    registry.dispose();
  });
});

describe("quietThreadAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  function setup(initial: OrchestrationV2ThreadProjection) {
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const quietAtom = createEnvironmentThreadDetailAtoms(() => stateAtom).quietThreadAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(quietAtom);
    return {
      read: () => registry.get(quietAtom),
      [Symbol.dispose]: () => registry.dispose(),
      push: (projection: OrchestrationV2ThreadProjection | null) =>
        registry.set(
          stateAtom,
          AsyncResult.success({
            ...EMPTY_ENVIRONMENT_THREAD_STATE,
            data: Option.fromNullishOr(projection),
          }),
        ),
    };
  }

  it("keeps the same value through streamed text", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello there", updatedAt: later }, later));
    expect(thread.read()).toBe(first);
  });

  it("passes a structure change on", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello", status: "completed", streaming: false }));
    const next = thread.read();
    expect(next).not.toBe(first);
    expect(next?.projection.turnItems[0]).toMatchObject({ status: "completed", streaming: false });
  });

  it("discards structure held before the thread resets", () => {
    const initial = withItem(assistant);
    using thread = setup(initial);
    const first = thread.read();
    thread.push(replaceItem(initial, { ...assistant, text: "Hello" }));
    expect(thread.read()).toBe(first);
    thread.push(null);
    expect(thread.read()).toBeNull();
    const reset = withItem({ ...assistant, title: "Restored", text: "New snapshot" });
    thread.push(reset);
    expect(thread.read()).not.toBe(first);
    expect(thread.read()?.projection.turnItems[0]).toMatchObject({ title: "Restored" });
    thread.push(replaceItem(reset, { ...assistant, title: "Restored", text: "More text" }));
    expect(thread.read()?.projection.turnItems[0]).toMatchObject({ title: "Restored" });
  });

  it("leaves out the fields that streaming moves", () => {
    const thread = setup(withItem(assistant));
    const projection = thread.read()?.projection;
    expect(projection).not.toHaveProperty("updatedAt");
    expect(projection?.thread).not.toHaveProperty("updatedAt");
    expect(projection?.thread).not.toHaveProperty("lastVisitedAt");
    expect(projection?.turnItems[0]).not.toHaveProperty("text");
    expect(projection?.turnItems[0]).not.toHaveProperty("updatedAt");
    expect(projection?.visibleTurnItems[0]?.item).not.toHaveProperty("text");
    expect(projection?.visibleTurnItems[0]?.item).toMatchObject({
      messageId: assistant.messageId,
      streaming: true,
    });
  });
});

describe("timelineVisibleTurnItemsAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  it("holds through streamed assistant text while the message reads its own text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem(assistant)),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    registry.mount(textAtom);
    const push = (item: OrchestrationV2TurnItem) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem(item, later)),
        }),
      );
    const first = registry.get(timelineAtom);

    push({ ...assistant, text: "Hello", updatedAt: later });
    expect(registry.get(timelineAtom)).toBe(first);
    expect(registry.get(textAtom)).toBe("Hello");

    push({ ...assistant, text: "Hello", streaming: false, status: "completed" });
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "Hello", streaming: false });
    registry.dispose();
  });
});

describe("assistantMessageTextAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const other = { ...assistant, id: TurnItemId.make("other"), text: "other", ordinal: 0 };
  const row = (
    item: OrchestrationV2TurnItem,
    position: number,
    overrides: Partial<VisibleRow> = {},
  ): VisibleRow => ({
    position,
    visibility: "local",
    sourceThreadId: v2ThreadId,
    sourceItemId: item.id,
    item,
    ...overrides,
  });
  const inherited = { visibility: "inherited", sourceThreadId: "fork-source" as never } as const;
  const withRows = (visibleTurnItems: ReadonlyArray<VisibleRow>) => ({
    ...v2Projection,
    visibleTurnItems,
  });

  function readText(initial: OrchestrationV2ThreadProjection) {
    const toState = (projection: OrchestrationV2ThreadProjection) =>
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) });
    const stateAtom = Atom.make(toState(initial));
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(textAtom);
    return {
      text: () => registry.get(textAtom),
      set: (projection: OrchestrationV2ThreadProjection) =>
        registry.set(stateAtom, toState(projection)),
      [Symbol.dispose]: () => {
        unmount();
        registry.dispose();
      },
    };
  }

  it("skips the rows before a streaming message once it has found it", () => {
    let idReads = 0;
    const rows = Array.from({ length: 1000 }, (_, position) => {
      const id = TurnItemId.make(`item-${position}`);
      const item: OrchestrationV2TurnItem = {
        ...assistant,
        ordinal: position,
        get id() {
          idReads++;
          return id;
        },
      };
      return row(item, position, { sourceItemId: id });
    });
    const streaming = { ...assistant, ordinal: 1000 };
    const initial = withRows([...rows, row(streaming, 1000)]);
    using reader = readText(initial);
    expect(reader.text()).toBe("Hel");
    idReads = 0;

    const streamed = replaceItem(initial, { ...streaming, text: "Hello" });
    reader.set(streamed);

    expect(reader.text()).toBe("Hello");
    expect(idReads).toBe(0);

    reader.set({ ...streamed, updatedAt: later });
    expect(reader.text()).toBe("Hello");
    expect(idReads).toBe(0);
  });

  it("keeps answering from the first row with the id", () => {
    const local = { ...assistant, text: "A", ordinal: 1 };
    const initial = withRows([
      row({ ...assistant, text: "ancestor", ordinal: 0 }, 0, inherited),
      row(local, 1),
    ]);
    using reader = readText(initial);
    expect(reader.text()).toBe("ancestor");

    reader.set(replaceItem(initial, { ...local, text: "AB" }));
    expect(reader.text()).toBe("ancestor");
  });

  it("answers null when the first row with the id is not an assistant message", () => {
    const local = { ...assistant, text: "A", ordinal: 1 };
    const initial = withRows([
      row({ ...assistant, type: "reasoning", text: "thought", ordinal: 0 }, 0, inherited),
      row(local, 1),
    ]);
    using reader = readText(initial);
    expect(reader.text()).toBeNull();

    reader.set(replaceItem(initial, { ...local, text: "AB" }));
    expect(reader.text()).toBeNull();
  });

  it("follows the target through type rewrites, finalization, and unrelated replacements", () => {
    const target = { ...assistant, ordinal: 1 };
    const initial = withRows([row(target, 0), row({ ...other, ordinal: 2 }, 1)]);
    using reader = readText(initial);

    const steps: ReadonlyArray<readonly [OrchestrationV2TurnItem, string | null]> = [
      [{ ...other, ordinal: 2, text: "unrelated" }, "Hel"],
      [{ ...target, type: "reasoning", text: "thinking" }, null],
      [{ ...target, text: "back" }, "back"],
      [{ ...target, text: "done", streaming: false, status: "completed" }, "done"],
    ];
    let projection: OrchestrationV2ThreadProjection = initial;
    for (const [item, expected] of steps) {
      projection = replaceItem(projection, item);
      reader.set(projection);
      expect(reader.text()).toBe(expected);
    }
  });

  it("moves the first match when a hinted replacement changes which row has the id", () => {
    const sourceId = TurnItemId.make("source");
    const laterRow = row({ ...assistant, text: "later", ordinal: 1 }, 1, {
      sourceItemId: sourceId,
    });
    const earlier = { ...other, ordinal: 0 };
    const cases: ReadonlyArray<{
      readonly rows: ReadonlyArray<VisibleRow>;
      readonly replacement: OrchestrationV2TurnItem;
      readonly before: string | null;
      readonly after: string | null;
    }> = [
      {
        rows: [row(earlier, 0, { sourceItemId: assistant.id }), laterRow],
        replacement: { ...assistant, text: "earlier", ordinal: 0 },
        before: "later",
        after: "earlier",
      },
      {
        rows: [row(earlier, 0, { sourceItemId: assistant.id })],
        replacement: { ...assistant, text: "appeared", ordinal: 0 },
        before: null,
        after: "appeared",
      },
      {
        rows: [
          row({ ...assistant, text: "first", ordinal: 0 }, 0, { sourceItemId: other.id }),
          laterRow,
        ],
        replacement: earlier,
        before: "first",
        after: "later",
      },
      {
        rows: [row({ ...assistant, text: "only", ordinal: 0 }, 0, { sourceItemId: other.id })],
        replacement: earlier,
        before: "only",
        after: null,
      },
    ];
    for (const { rows, replacement, before, after } of cases) {
      const initial = withRows(rows);
      using reader = readText(initial);
      expect(reader.text()).toBe(before);

      const next = replaceItem(initial, replacement);
      expect(
        getProjectionArrayReplacementIndex(initial.visibleTurnItems, next.visibleTurnItems),
      ).toBe(0);
      reader.set(next);
      expect(reader.text()).toBe(after);
    }
  });

  it("finds a row that was missing, and loses one that leaves, across unhinted changes", () => {
    const target = { ...assistant, ordinal: 1 };
    const missing = withRows([row(other, 0)]);
    using reader = readText(missing);
    expect(reader.text()).toBeNull();

    const unrelated = replaceItem(missing, { ...other, text: "other 2" });
    reader.set(unrelated);
    expect(reader.text()).toBeNull();

    const appeared = replaceItem(unrelated, target);
    reader.set(appeared);
    expect(reader.text()).toBe("Hel");

    const earlier = replaceItem(appeared, { ...target, text: "moved", ordinal: -1 });
    expect(earlier.visibleTurnItems.map((visible) => visible.item.id)).toEqual([
      target.id,
      other.id,
    ]);
    reader.set(earlier);
    expect(reader.text()).toBe("moved");

    reader.set(withRows([row(other, 0)]));
    expect(reader.text()).toBeNull();
  });

  it("reads the latest rows across skipped deltas, overlays, and an emptied thread", () => {
    const target = { ...assistant, ordinal: 1 };
    const question: OrchestrationV2TurnItem = {
      ...assistant,
      id: TurnItemId.make("question"),
      type: "user_input_request",
      requestId: "request-1" as never,
      questions: [],
      ordinal: 0,
    } as never;
    const initial = {
      ...withRows([row(question, 0), row(target, 1)]),
      runtimeRequests: [
        { id: "request-1", status: "resolved", answers: {} },
      ] as unknown as OrchestrationV2ThreadProjection["runtimeRequests"],
    };
    expect(createQuestionHistoryProjector()(initial)).not.toBe(initial.visibleTurnItems);
    using reader = readText(initial);
    expect(reader.text()).toBe("Hel");

    const first = replaceItem(initial, { ...target, text: "Hell" });
    const second = replaceItem(first, { ...target, text: "Hello" });
    reader.set(second);
    expect(reader.text()).toBe("Hello");

    reader.set(replaceItem(second, { ...target, text: "Hello!" }));
    expect(reader.text()).toBe("Hello!");

    reader.set(withRows([]));
    expect(reader.text()).toBeNull();
  });
});

it("only compares replaced entries in a streamed reducer delta", () => {
  const size = 100;
  let slotReads = 0;
  const countReads = <T>(items: ReadonlyArray<T>): ReadonlyArray<T> =>
    new Proxy(items, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) slotReads++;
        return Reflect.get(target, key, receiver);
      },
    });
  const items = Array.from({ length: size }, (_, index) => ({
    ...assistant,
    id: TurnItemId.make(`item-${index}`),
    ordinal: index,
  }));
  const before = {
    ...v2Projection,
    turnItems: countReads(items),
    visibleTurnItems: countReads(
      items.map((item, position) => ({
        item,
        position,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
      })),
    ),
  };
  const next = applyOrchestrationV2ProjectionEvent(before, {
    id: EventId.make("text-delta"),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: { ...items.at(-1)!, text: "Hello", updatedAt: later },
  });
  slotReads = 0;

  expect(sameThreadStructure(before, next!)).toBe(true);
  expect(slotReads).toBeLessThanOrEqual(2);
});

function replaceItem(projection: OrchestrationV2ThreadProjection, item: OrchestrationV2TurnItem) {
  return applyOrchestrationV2ProjectionEvent(projection, {
    id: EventId.make(`event-${item.id}`),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: item.updatedAt,
    payload: item,
  })!;
}

it("matches full structure comparisons across streamed, batched, and reordered updates", () => {
  const message = { ...assistant, ordinal: 2 };
  const reasoning = {
    ...assistant,
    id: TurnItemId.make("reasoning"),
    type: "reasoning" as const,
    ordinal: 1,
  };
  const initial = mergeOlderHistoryIntoProjection(withItem(message), [
    withItem(reasoning).visibleTurnItems[0]!,
  ]);
  const updates = [
    { ...message, text: "Hello", updatedAt: later },
    { ...reasoning, text: "Thinking", updatedAt: later },
    { ...reasoning, text: "Done", status: "completed" as const, streaming: false },
    { ...message, text: "Hello there", updatedAt: later },
    { ...message, text: "Hello there", ordinal: 0 },
    { ...message, text: "More text", ordinal: 0 },
    { ...message, text: "More text", ordinal: 2 },
    { ...message, text: "More text", runId: RunId.make("another-run") },
  ];
  const projections = [initial];
  const withoutHints = (projection: OrchestrationV2ThreadProjection) => ({
    ...projection,
    turnItems: projection.turnItems.slice(),
    visibleTurnItems: projection.visibleTurnItems.slice(),
  });
  const consecutive: boolean[] = [];
  for (const item of updates) {
    const previous = projections.at(-1)!;
    const next = replaceItem(previous, item);
    consecutive.push(sameThreadStructure(previous, next));
    // All earlier snapshots include readers that skip one or several updates in a batch.
    for (const before of projections) {
      expect(sameThreadStructure(before, next)).toBe(
        sameThreadStructure(withoutHints(before), withoutHints(next)),
      );
    }
    projections.push(next);
  }

  // A resumed snapshot can reuse item ids while changing a different row.
  const snapshot = withoutHints(projections[1]!);
  const resumed = replaceItem(snapshot, { ...reasoning, title: "Restored reasoning" });
  const sibling = replaceItem(initial, { ...message, text: "Another stream" });
  const reconnected = replaceItem(resumed, { ...message, text: "Resumed stream" });
  for (const before of [initial, sibling, projections[1]!, resumed]) {
    expect(sameThreadStructure(before, reconnected)).toBe(
      sameThreadStructure(withoutHints(before), withoutHints(reconnected)),
    );
  }
  expect(sameThreadStructure(sibling, reconnected)).toBe(false);
  expect(sameThreadStructure(resumed, reconnected)).toBe(true);

  expect(consecutive).toEqual([true, true, false, true, false, true, false, false]);
  expect(sameThreadStructure(initial, projections[4]!)).toBe(false);
  expect(projections[5]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [assistant.id, 0],
    [reasoning.id, 1],
  ]);
  expect(projections[7]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [reasoning.id, 0],
    [assistant.id, 1],
  ]);
});
