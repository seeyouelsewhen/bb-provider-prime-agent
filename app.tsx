import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_useThread,
} from "@get-bb/plugin-sdk/app";
import { cancelSubagentAction, useCancelData, type CancelData } from "./src/ui/cancel-subagent.js";
import { GoalBanner, QuotaBanner } from "./src/composer-banners.js";
import { HarnessTab } from "./src/ui/harness-tab.js";
import { HeartbeatsInfo, SchedulesInfo, SESSION_GROUP, SessionRows, SystemPromptTab } from "./src/ui/info.js";
import { CellBody } from "./src/ui/cell-body.js";
import { PrimeSettings } from "./src/ui/settings-page.js";
import { SessionsPage } from "./src/ui/sessions-page.js";

const isPrimeThread = ({ threadId }: { threadId: string }) =>
  experimental_useThread(threadId).thread?.providerId === "prime";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "prime-roster",
    title: "Prime sessions",
    icon: "ListTree",
    path: "prime-roster",
    component: SessionsPage,
  });
  app.slots.settingsSection({
    id: "prime-switches",
    title: "Prime Agent",
    component: PrimeSettings,
  });
  app.composer.customize({
    id: "prime-goal",
    scopes: ["thread"],
    banners: [
      { id: "goal-card", chrome: "bare", component: GoalBanner },
      { id: "quota-notice", chrome: "bare", component: QuotaBanner },
    ],
  });
  // python_repl cells are generic tool rows of this provider: bb keeps the header and the grouping, the body shows highlighted code.
  app.slots.experimental_timelineRenderer({ kind: "tool", component: CellBody });
  app.slots.experimental_threadAction<CancelData>({
    id: "cancel-subagent",
    title: "Cancel subagent",
    icon: "X",
    group: experimental_THREAD_ACTION_GROUPS.lifecycle,
    useData: useCancelData,
    item: ({ thread, data }) => cancelSubagentAction(thread.id, data),
  });
  app.slots.experimental_threadInfoRow({
    id: "session-details",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    component: SessionRows,
  });
  app.slots.experimental_threadInfoSection({ id: "heartbeats", group: SESSION_GROUP, component: HeartbeatsInfo });
  app.slots.experimental_threadInfoSection({ id: "schedules", group: SESSION_GROUP, component: SchedulesInfo });
  app.slots.experimental_tab({
    id: "prime-system-prompt",
    title: "System prompt",
    icon: "FileText",
    context: { kind: "thread" },
    availability: "action",
    layout: "flush",
    component: SystemPromptTab,
    useVisible: isPrimeThread,
  });
  app.slots.experimental_tab({
    id: "prime-harness",
    title: "Harness",
    icon: "Brain",
    context: { kind: "thread" },
    availability: "action",
    component: HarnessTab,
    useVisible: isPrimeThread,
  });
});
