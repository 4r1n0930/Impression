import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Socket } from "socket.io-client";
import { MessageCircle, Send, X } from "lucide-react";

interface ChatMessage {
  id: string;
  text: string;
  senderName: string;
  role: string;
  participantId: string | null;
  sentAt: string;
}

interface InterviewChatProps {
  socket: Socket;
  roomName: string;
  participantId: string;
  isOpen: boolean;
  onClose: () => void;
}

const MAX_MESSAGES = 100;

export default function InterviewChat({
  socket,
  roomName,
  participantId,
  isOpen,
  onClose,
}: InterviewChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isConnected, setIsConnected] = useState(socket.connected);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleHistory = (history: ChatMessage[]) => {
      setMessages(Array.isArray(history) ? history.slice(-MAX_MESSAGES) : []);
    };
    const handleMessage = (message: ChatMessage) => {
      setMessages((current) => {
        if (current.some((item) => item.id === message.id)) return current;
        return [...current, message].slice(-MAX_MESSAGES);
      });
    };
    const handleConnect = () => setIsConnected(true);
    const handleDisconnect = () => setIsConnected(false);

    socket.on("chat:history", handleHistory);
    socket.on("chat:message", handleMessage);
    socket.on("connect", handleConnect);
    socket.on("disconnect", handleDisconnect);

    return () => {
      socket.off("chat:history", handleHistory);
      socket.off("chat:message", handleMessage);
      socket.off("connect", handleConnect);
      socket.off("disconnect", handleDisconnect);
    };
  }, [socket]);

  useEffect(() => {
    if (isOpen && socket.connected) socket.emit("chat:history:request");
  }, [isOpen, socket, roomName]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isOpen]);

  const sendMessage = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (!socket.connected) {
      setError("Chat is disconnected. Reconnecting...");
      return;
    }

    socket.emit("chat:send", { text }, (result: { ok?: boolean; error?: string }) => {
      if (!result?.ok) {
        setError(result?.error || "Message could not be sent.");
        return;
      }
      setError(null);
      setDraft("");
    });
  };

  if (!isOpen) return null;

  return (
    <aside className="interview-chat-drawer" aria-label="Interview chat">
      <header className="interview-chat-header">
        <div className="interview-chat-title">
          <MessageCircle size={17} />
          <div>
            <h3>Room chat</h3>
            <span>{isConnected ? "Messages are visible to everyone" : "Reconnecting..."}</span>
          </div>
        </div>
        <button type="button" className="interview-chat-close" onClick={onClose} aria-label="Close chat">
          <X size={17} />
        </button>
      </header>

      <div className="interview-chat-messages" role="log" aria-live="polite" aria-relevant="additions">
        {messages.length === 0 ? (
          <div className="interview-chat-empty">No messages yet. Start the conversation.</div>
        ) : (
          messages.map((message) => {
            const isMine = message.participantId === participantId;
            return (
              <article className={`interview-chat-message ${isMine ? "mine" : ""}`} key={message.id}>
                <div className="interview-chat-message-meta">
                  <span>{isMine ? "You" : message.senderName}</span>
                  <time dateTime={message.sentAt}>
                    {new Date(message.sentAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  </time>
                </div>
                <p>{message.text}</p>
              </article>
            );
          })
        )}
        <div ref={messagesEndRef} />
      </div>

      <form className="interview-chat-form" onSubmit={sendMessage}>
        <div className="interview-chat-input-wrap">
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={2000}
            placeholder="Write a message..."
            aria-label="Write a chat message"
          />
          <button type="submit" disabled={!draft.trim() || !isConnected} aria-label="Send message">
            <Send size={16} />
          </button>
        </div>
        {error && <p className="interview-chat-error" role="alert">{error}</p>}
      </form>
    </aside>
  );
}
