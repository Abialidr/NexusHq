export interface JobChatTurn {
  id: string;
  question: string;
  answer: string;
  status: string;
  error: string;
  created_at: string;
}
export const JOB_CHAT_MESSAGE_LIMIT = 4000;
export const JOB_CHAT_HISTORY_LIMIT = 100;
