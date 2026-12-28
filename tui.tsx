/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { SyntaxStyle, TextAttributes } from "@opentui/core"
import type { ResolvedTheme } from "@opencode/theme/tui"
import { Show, createSignal } from "solid-js"

const RECENT_MESSAGES = 10
const PROMPTS_UNTIL_STALE = 3
const TIMEOUT_MS = 45_000
const DEFAULT_KEYBIND = "<leader>v"
// The server loads its base configuration and model catalog lazily. The first
// generate.text call can briefly fail with ModelNotFoundError until that boot
// finishes, so retry that error with backoff before surfacing it.
const MODEL_NOT_FOUND_RETRY_MS = [200, 400, 800, 1600, 3200] as const

type ModelChoice = {
  providerID: string
  modelID: string
  variant?: string
}

type SignalPair<T> = [() => T, (value: T) => void]

function signalFor<T>(map: Map<string, SignalPair<T>>, sessionID: string, initial: T): SignalPair<T> {
  let pair = map.get(sessionID)
  if (!pair) {
    pair = createSignal<T>(initial) as SignalPair<T>
    map.set(sessionID, pair)
  }
  return pair
}

function readConfiguredModel(options: Readonly<Record<string, any>>): {
  model?: ModelChoice
  error?: string
} {
  const providerID = typeof options.providerID === "string" ? options.providerID.trim() : ""
  const modelID = typeof options.modelID === "string" ? options.modelID.trim() : ""
  const variant = typeof options.variant === "string" ? options.variant.trim() : ""

  if (Boolean(providerID) !== Boolean(modelID)) {
    return { error: "Set both providerID and modelID, or neither" }
  }
  if (!providerID) {
    if (variant) return { error: "Set providerID and modelID to use variant" }
    return {}
  }
  return { model: { providerID, modelID, ...(variant ? { variant } : {}) } }
}

function readKeybind(options: Readonly<Record<string, any>>): string {
  const value = typeof options.keybind === "string" ? options.keybind.trim() : ""
  return value || DEFAULT_KEYBIND
}

function messageText(message: any): string | null {
  if (message?.type === "user") {
    const text = typeof message.text === "string" ? message.text.trim() : ""
    return text ? `user: ${text}` : null
  }
  if (message?.type === "assistant") {
    const text = (message.content ?? [])
      .filter((part: any) => part?.type === "text")
      .map((part: any) => part.text ?? "")
      .join(" ")
      .trim()
    return text ? `assistant: ${text}` : null
  }
  return null
}

function modelFromRef(ref: any): ModelChoice | undefined {
  const providerID = ref?.providerID
  const modelID = ref?.id
  if (typeof providerID !== "string" || typeof modelID !== "string") return undefined
  const variant = typeof ref?.variant === "string" && ref.variant.trim() ? ref.variant.trim() : undefined
  return { providerID, modelID, ...(variant ? { variant } : {}) }
}

function inferSessionModel(messages: any[]): ModelChoice | undefined {
  for (const message of [...messages].reverse()) {
    if (message?.type !== "assistant") continue
    const model = modelFromRef(message?.model)
    if (model) return model
  }
  return undefined
}

function isModelNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  if (record._tag === "ModelNotFoundError" || record.name === "ModelNotFoundError") return true
  return typeof record.message === "string" && record.message.startsWith("Model not found:")
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function generateTextWithRetry<T>(run: () => Promise<T>, canRetry: () => boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (!isModelNotFoundError(error) || attempt >= MODEL_NOT_FOUND_RETRY_MS.length || !canRetry()) {
        throw error
      }
      await sleep(MODEL_NOT_FOUND_RETRY_MS[attempt])
    }
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Recap timed out")), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function buildPrompt(transcript: string, previousRecap: string | null): string {
  return `You are a summarization assistant. Output only Markdown - no tools, no files, no questions.

Summarize this coding session in ~40 words across these sections:

**Working on:** one sentence - what is being built or explored
**Done:** max 2 bullets, <=6 words each (skip if nothing yet)
**Next:** max 1 bullet - the immediate next step (skip if none)

No intro, no outro, no extra sections. Output only the Markdown.
${previousRecap ? `\nPREVIOUS RECAP (context for earlier history):\n${previousRecap}\n` : ""}
RECENT TRANSCRIPT (last ${RECENT_MESSAGES} messages):
${transcript}`
}

type RecapSidebarProps = {
  recap: () => string | null
  loading: () => boolean
  syntaxStyle: (theme: ResolvedTheme) => SyntaxStyle
  onRecap: () => void
}

function RecapSidebar(props: RecapSidebarProps) {
  const context = usePlugin()

  return (
    <box flexDirection="column">
      <text
        fg={props.loading() ? context.theme.text.muted : context.theme.text.base}
        attributes={TextAttributes.BOLD}
        onMouseDown={() => {
          if (!props.loading()) props.onRecap()
        }}
      >
        {props.loading() ? "Recapping..." : "Recap"}
      </text>
      <Show when={props.recap() !== null && !props.loading()}>
        <markdown
          content={props.recap()!}
          syntaxStyle={props.syntaxStyle(context.theme)}
          fg={context.theme.text.muted}
        />
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "opencode-recap.sidebar",
  setup(context) {
    const configured = readConfiguredModel(context.options)
    const keybind = readKeybind(context.options)
    const syntaxOwner = context.renderer.nativeScene

    // Syntax styles are native resources owned by the renderer, so keep this
    // cache per setup and release it when the plugin shuts down.
    let cachedTheme: ResolvedTheme | undefined
    let cachedStyle: SyntaxStyle | undefined

    const syntaxStyle = (theme: ResolvedTheme): SyntaxStyle => {
      if (theme !== cachedTheme || !cachedStyle) {
        const previous = cachedStyle
        const style = SyntaxStyle.fromStyles(
          {
            comment: { fg: theme.syntax.comment },
            keyword: { fg: theme.syntax.keyword },
            function: { fg: theme.syntax.function },
            variable: { fg: theme.syntax.variable },
            string: { fg: theme.syntax.string },
            number: { fg: theme.syntax.number },
            type: { fg: theme.syntax.type },
            operator: { fg: theme.syntax.operator },
            punctuation: { fg: theme.syntax.punctuation },
          },
          syntaxOwner,
        )
        cachedTheme = theme
        cachedStyle = style
        if (previous) {
          void context.renderer.idle().then(() => previous.destroy())
        }
      }
      return cachedStyle
    }

    const recaps = new Map<string, SignalPair<string | null>>()
    const loadings = new Map<string, SignalPair<boolean>>()
    const promptCounts = new Map<string, number>()
    const lastStatus = new Map<string, string>()

    const catalogModelFor = (choice: ModelChoice) => {
      const models = context.data.location.model.list(context.location)
      if (!models || models.length === 0) return { known: false, id: choice.modelID, model: undefined }
      const match = models.find(
        (entry) =>
          entry.providerID === choice.providerID &&
          (entry.id === choice.modelID || entry.modelID === choice.modelID),
      )
      return { known: true, id: match?.id ?? choice.modelID, model: match }
    }

    const recapFor = (sessionID: string) => signalFor(recaps, sessionID, null)
    const loadingFor = (sessionID: string) => signalFor(loadings, sessionID, false)

    // Slot content is mounted when the claim changes, so remount the sidebar
    // whenever the visible recap or loading state changes.
    let unregisterSidebar: (() => void) | undefined
    let refreshSidebar: () => void = () => {}

    const generate = async (sessionID: string) => {
      const [, setRecap] = recapFor(sessionID)
      const [isLoading, setLoading] = loadingFor(sessionID)
      if (isLoading()) return

      setLoading(true)
      refreshSidebar()
      try {
        if (configured.error) throw new Error(configured.error)

        const response = await context.client.message.list({
          sessionID,
          limit: RECENT_MESSAGES,
          order: "desc",
        })
        const messages = [...(response.data ?? [])].reverse()

        const transcript = messages
          .map(messageText)
          .filter((line): line is string => line !== null)
          .join("\n\n")

        if (!transcript) {
          setRecap("*Nothing to summarize yet.*")
          return
        }

        const selected = context.ui.model.current()
        const selectedModel: ModelChoice | undefined = selected
          ? {
              providerID: selected.providerID,
              modelID: selected.modelID,
              ...(selected.variant ? { variant: selected.variant } : {}),
            }
          : undefined
        const model =
          configured.model ??
          selectedModel ??
          modelFromRef(context.data.session.get(sessionID)?.model) ??
          inferSessionModel(messages)

        if (!model) throw new Error("No model selected")

        const catalogModel = catalogModelFor(model)
        const canRetryModelNotFound = () => !catalogModel.known || catalogModel.model !== undefined
        const prompt = buildPrompt(transcript, recapFor(sessionID)[0]())
        const result = await withTimeout(
          generateTextWithRetry(
            () =>
              context.client.generate.text({
                prompt,
                model: {
                  providerID: model.providerID,
                  id: catalogModel.id,
                  ...(model.variant ? { variant: model.variant } : {}),
                },
              }),
            canRetryModelNotFound,
          ),
          TIMEOUT_MS,
        )

        const text = result.text?.trim()
        setRecap(text || "*No summary generated.*")
        promptCounts.set(sessionID, 0)
      } catch (error) {
        setRecap(`*Recap failed: ${errorMessage(error)}*`)
      } finally {
        setLoading(false)
        refreshSidebar()
      }
    }

    const mountSidebar = () => {
      unregisterSidebar?.()
      unregisterSidebar = context.ui.slot({
        append: "sidebar.content",
        render: (input) => {
          const [recap] = recapFor(input.sessionID)
          const [loading] = loadingFor(input.sessionID)
          return (
            <RecapSidebar
              recap={recap}
              loading={loading}
              syntaxStyle={syntaxStyle}
              onRecap={() => void generate(input.sessionID)}
            />
          )
        },
      })
    }
    refreshSidebar = mountSidebar
    mountSidebar()

    const stopStatus = context.data.on("session.status", (event) => {
      const sessionID = event.data.sessionID
      const [recap] = recapFor(sessionID)
      if (recap() === null) return

      const status = event.data.status.type
      if (status === "busy" && lastStatus.get(sessionID) !== "busy") {
        const count = (promptCounts.get(sessionID) ?? 0) + 1
        promptCounts.set(sessionID, count)
        if (count >= PROMPTS_UNTIL_STALE) {
          recapFor(sessionID)[1](null)
          promptCounts.set(sessionID, 0)
          refreshSidebar()
        }
      }
      lastStatus.set(sessionID, status)
    })

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "recap.generate",
          title: "Recap this session",
          description: "Summarize the recent conversation in the sidebar",
          group: "Recap",
          bind: keybind,
          palette: true,
          run: () => {
            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({
                variant: "warning",
                message: "Open a session to generate a recap",
              })
              return
            }
            void generate(route.sessionID)
          },
        },
      ],
      bindings: ["recap.generate"],
    }))

    return async () => {
      stopStatus()
      unregisterSidebar?.()
      await context.renderer.idle()
      cachedStyle?.destroy()
      cachedStyle = undefined
      cachedTheme = undefined
    }
  },
})
