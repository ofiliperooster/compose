export type ChatSummary = {
  outbox_id: string;
  conversation_key: string;
  group_name: string;
  unread_count: number;
  language?: string;
  latest_message_id: string | null;
  sender_name: string | null;
  preview: string | null;
};

type Job = {
  title: string;
  body: string;
  data: Record<string, unknown>;
};

export function isChatPush(job: Job) {
  return (
    job.data.type === "chat" ||
    job.data.type === "student" ||
    job.data.publication_channel === "chat" ||
    job.data.publication_channel === "student"
  );
}

export function summarizeChatPush<T extends Job>(
  job: T,
  summary?: ChatSummary,
): T {
  if (!isChatPush(job) || !summary) return job;

  const amount = Number(summary.unread_count);
  const data = { ...job.data };

  if (
    summary.latest_message_id &&
    summary.latest_message_id !== job.data.message_id
  ) {
    delete data.image_url;
  }

  const suffix = summary.language === "en"
    ? "messages"
    : summary.language === "es"
    ? "mensajes"
    : "mensagens";

  const label = amount > 1
    ? `${summary.group_name} · ${amount} ${suffix}`
    : summary.group_name;

  return {
    ...job,
    title: label,
    body: summary.preview != null
      ? `${summary.sender_name || "Casa de Isabel"}: ${summary.preview}`
      : job.body,
    data: {
      ...data,
      type: "chat",
      publication_channel: "chat",
      message_id: summary.latest_message_id || job.data.message_id,
      group_id: summary.conversation_key === "general"
        ? null
        : summary.conversation_key,
      unread_count: amount,
      conversation_key: summary.conversation_key,
    },
  };
}

export function chatGrouping(job: Job) {
  if (!isChatPush(job)) return {};

  const conversation = typeof job.data.group_id === "string"
    ? job.data.group_id
    : "general";

  return {
    android_group: "casa-community",
    collapse_id: `chat-${conversation}`,
    thread_id: "casa-community",
    web_push_topic: `chat-${conversation}`,
  };
}
