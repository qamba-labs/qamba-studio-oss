// WHICH USER MESSAGE OWNS WHICH CHANGES (COSTU-47).
//
// Edit and Revert live under the message that ASKED, not under the reply,
// because the question is what a person scans for ("undo what I asked for
// there"). That moves the association problem here: a turn can have several
// assistant rows (a tool round, then prose), a reply can still be streaming,
// and a thread can end on an unanswered question. Getting it wrong offers to
// revert somebody else's turn — so it is pure and tested rather than inlined.

export interface TurnRow { id: string; role: string; streaming?: boolean; content: unknown }

export interface TurnActions {
  /** every assistant/tool row that answered this message, oldest first */
  replyIds: string[];
  /** the reply RevertTurnDialog walks back from (the newest one) */
  lastReplyId: string | null;
  /** the journal of everything the turn wrote, merged in reply order */
  ops: Record<string, unknown>[] | null;
  /** the turn's last reply is the last row in the thread */
  isLast: boolean;
  /** a reply is still being written — offer nothing until it settles */
  settling: boolean;
}

/**
 * @param messages the thread, OLDEST FIRST
 * @param opsOf    reads a row's `changes` journal (directorRevert.changesOf)
 * @returns user message id -> the actions its turn supports
 */
export function turnActions(
  messages: readonly TurnRow[],
  opsOf: (content: unknown) => Record<string, unknown>[] | null,
): Map<string, TurnActions> {
  const out = new Map<string, TurnActions>();
  const lastId = messages.length ? messages[messages.length - 1].id : null;
  let cur: TurnActions | null = null;
  for (const m of messages) {
    if (m.role === "user") {
      cur = { replyIds: [], lastReplyId: null, ops: null, isLast: false, settling: false };
      out.set(m.id, cur);
      continue;
    }
    if (!cur) continue;               // replies before any question belong to nobody
    cur.replyIds.push(m.id);
    cur.lastReplyId = m.id;
    cur.isLast = m.id === lastId;
    if (m.streaming) cur.settling = true;
    const ops = opsOf(m.content);
    if (ops?.length) cur.ops = [...(cur.ops ?? []), ...ops];
  }
  return out;
}
