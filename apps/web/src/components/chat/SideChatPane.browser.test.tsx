import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render, act } from "../../../test/render";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";

const state = vi.hoisted(() => ({
  completions: [] as Array<(result: unknown) => void>,
}));

vi.mock(import("../ChatView"), () => ({ default: () => null }));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: ((ref: { threadId: string }) => ({
    id: ref.threadId,
    title: ref.threadId,
    runtime: null,
  })) as never,
  useQuietThreadProjection: (() => ({
    projection: { runs: [{ id: "run", ordinal: 1, status: "completed" }] },
  })) as never,
}));
vi.mock(import("../../state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellHasSnapshot: () => true,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: (() => false) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => () => new Promise((resolve) => state.completions.push(resolve))) as never,
}));

function setup() {
  state.completions = [];
}

it.each(["Bring back", "Delete side chat"])(
  "keeps pending %s actions with their thread when reusing the pane",
  async (action) => {
    setup();
    const environmentId = EnvironmentId.make("side-chat-lifecycle");
    const parentRef = scopeThreadRef(environmentId, ThreadId.make("parent"));
    const pane = (id: string) => (
      <RightPanelSurfaceContent
        surface={{ id: `side-chat:${id}`, kind: "side-chat", threadId: ThreadId.make(id) }}
        activeSurfaceId={`side-chat:${id}`}
        threadRef={parentRef}
        environmentId={environmentId}
        visible
        composerDraftTarget={parentRef}
        keybindings={[]}
        configuredPreviewUrls={[]}
        workspaceMutationId={null}
        getShortcutContext={() => ({}) as never}
        onSendAnnotation={() => {}}
        onCloseSurface={() => {}}
        terminal={{} as never}
        pullRequest={{} as never}
        files={{} as never}
        sideChatParentPanel={{ openToolDiff: () => {}, runShellCommand: () => {} }}
      />
    );
    await using screen = await render(pane("a"));
    const element = screen.container.querySelector("[data-side-chat-pane]");
    const button = screen.getByRole("button", { name: action, exact: true });
    const pending = () =>
      action === "Bring back"
        ? expect.element(button).toHaveAttribute("aria-disabled", "true")
        : expect.element(button).toBeDisabled();
    const available = () =>
      action === "Bring back"
        ? expect.element(button).not.toHaveAttribute("aria-disabled", "true")
        : expect.element(button).toBeEnabled();

    await button.click();
    await pending();
    await screen.rerender(pane("b"));
    expect(screen.container.querySelector("[data-side-chat-pane]")).toBe(element);
    await available();
    await button.click();
    await pending();
    expect(state.completions).toHaveLength(2);

    await screen.rerender(pane("a"));
    await pending();
    await screen.rerender(pane("b"));
    await act(() => state.completions[0]!({ _tag: "Success", value: undefined }));
    await pending();
    await act(() => state.completions[1]!({ _tag: "Success", value: undefined }));
    await available();
  },
);
