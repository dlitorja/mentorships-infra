"use client";

import { createContext, useContext } from "react";

import type { Id } from "@/convex/_generated/dataModel";

export interface ChatMessageRow {
  _id: Id<"workspaceMessages">;
  workspaceId: Id<"workspaces">;
  userId: string;
  content: string;
  type: "text" | "image" | "file" | "system";
  systemEventKind?: "joined" | "left" | "onboarding_kickoff" | "first_contact_escalation";
  senderRole?: "student" | "instructor" | "admin";
  authorDisplayName: string;
  sessionId?: Id<"sessions">;
}

export type ChatPaginationStatus =
  | "LoadingFirstPage"
  | "CanLoadMore"
  | "LoadingMore"
  | "Exhausted";

export interface ChatDataContextValue {
  workspaceId: Id<"workspaces"> | null;
  messages: ChatMessageRow[] | undefined;
  isLoading: boolean;
  status: ChatPaginationStatus;
  loadMore: (numItems: number) => void;
}

const ChatDataContext = createContext<ChatDataContextValue | null>(null);

export const ChatDataProvider = ChatDataContext.Provider;

export function useChatData(): ChatDataContextValue | null {
  return useContext(ChatDataContext);
}
