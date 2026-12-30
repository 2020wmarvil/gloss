// Incognito chats (SPEC → Incognito chats): sealed off from the user's machine.

/** Incognito is a kind of chat: a project's sessions can't be. */
export const ONLY_CHATS_INCOGNITO = 'Only chats can be incognito.'

/**
 * The whole system prompt of an incognito session, for an agent that lets Gloss replace its own
 * (Claude Code). Gloss's agent instructions follow it. It says nothing about the machine, the
 * folder or the user, so the answers start from a clean slate.
 */
export const INCOGNITO_PROMPT = `You are a helpful, knowledgeable assistant. Answer the user's questions directly and accurately, think problems through carefully, and say so when you aren't sure. You have no tools and no access to the user's computer or files: work only from what the user writes in this conversation.`

/**
 * Added to the agent instructions of an incognito session whose agent keeps its own system
 * prompt and tools (every agent but Claude Code). The agent can still reach the machine, so
 * this asks it not to.
 */
export const INCOGNITO_NOTICE = `This is an incognito session. Don't read, search, run or change anything on the user's computer, and don't use tools, unless the user explicitly asks in this conversation. Answer from your own knowledge and what the user writes here, not from the folder you were started in.`
