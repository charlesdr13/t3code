import { useSyncExternalStore } from "react";

function subscribe(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

const readVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

const readServerVisible = () => true;

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, readVisible, readServerVisible);
}
