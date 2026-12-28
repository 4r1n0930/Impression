import { useEffect, useState, type FormEvent } from "react";
import type { Socket } from "socket.io-client";

interface ReviewRatings {
  clarity: number;
  confidence: number;
  content: number;
  pacing: number;
}

interface PracticeReview {
  id: string;
  turnId: string;
  reviewerName: string;
  ratings: ReviewRatings;
  comment: string;
  submittedAt: string;
}

interface PracticeFeedbackProps {
  socket: Socket;
  turnId?: string;
  phase: string;
  speakerName?: string;
  topic?: string;
  isSpeaker: boolean;
}

const RATING_FIELDS: { key: keyof ReviewRatings; label: string }[] = [
  { key: "clarity", label: "Clarity" },
  { key: "confidence", label: "Confidence" },
  { key: "content", label: "Content" },
  { key: "pacing", label: "Pacing" },
];

const INITIAL_RATINGS: ReviewRatings = {
  clarity: 0,
  confidence: 0,
  content: 0,
  pacing: 0,
};

export default function PracticeFeedback({
  socket,
  turnId,
  phase,
  speakerName,
  topic,
  isSpeaker,
}: PracticeFeedbackProps) {
  const [reviews, setReviews] = useState<PracticeReview[]>([]);
  const [myReview, setMyReview] = useState<{ ratings: ReviewRatings; comment: string } | null>(null);
  const [ratings, setRatings] = useState<ReviewRatings>(INITIAL_RATINGS);
  const [comment, setComment] = useState("");
  const [error, setError] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    setReviews([]);
    setMyReview(null);
    setRatings(INITIAL_RATINGS);
    setComment("");
    setError("");

    const handleReviewList = (data: { turnId?: string; reviews?: PracticeReview[] }) => {
      if (data?.turnId === turnId && Array.isArray(data.reviews)) setReviews(data.reviews);
    };
    const handleNewReview = (review: PracticeReview) => {
      if (review?.turnId !== turnId) return;
      setReviews((current) => {
        const next = current.filter((item) => item.id !== review.id);
        return [...next, review].sort(
          (left, right) => new Date(left.submittedAt).getTime() - new Date(right.submittedAt).getTime()
        );
      });
    };
    const handleMyReview = (data: {
      turnId?: string;
      review?: { ratings: ReviewRatings; comment: string } | null;
    }) => {
      if (data?.turnId !== turnId) return;
      const saved = data.review || null;
      setMyReview(saved);
      if (saved) {
        setRatings(saved.ratings);
        setComment(saved.comment || "");
      }
    };

    socket.on("practice:review:list", handleReviewList);
    socket.on("practice:review:new", handleNewReview);
    socket.on("practice:review:mine", handleMyReview);
    if (turnId && socket.connected) socket.emit("practice:reviews:request");

    return () => {
      socket.off("practice:review:list", handleReviewList);
      socket.off("practice:review:new", handleNewReview);
      socket.off("practice:review:mine", handleMyReview);
    };
  }, [socket, turnId]);

  const submitReview = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!turnId || RATING_FIELDS.some(({ key }) => ratings[key] < 1 || ratings[key] > 5)) {
      setError("Please rate all four categories.");
      return;
    }
    if (!socket.connected) {
      setError("Connection lost. Reconnect before submitting your review.");
      return;
    }

    setIsSaving(true);
    setError("");
    socket.timeout(5000).emit(
      "practice:review:submit",
      { turnId, ratings, comment },
      (timeoutError: Error | null, result: { ok?: boolean; error?: string }) => {
        setIsSaving(false);
        if (timeoutError || !result?.ok) {
          setError(result?.error || "Could not save your review. Please try again.");
          return;
        }
        setMyReview({ ratings, comment: comment.trim() });
      }
    );
  };

  if (!turnId) return null;

  if (isSpeaker && phase === "complete") {
    const average = reviews.length
      ? (
          reviews.reduce(
            (sum, review) => sum + RATING_FIELDS.reduce((ratingSum, { key }) => ratingSum + review.ratings[key], 0) / 4,
            0
          ) / reviews.length
        ).toFixed(1)
      : null;

    return (
      <section className="practice-feedback practice-feedback-results" aria-live="polite">
        <header className="practice-feedback-heading">
          <div>
            <h2>Your turn feedback</h2>
            <p>{reviews.length} {reviews.length === 1 ? "review" : "reviews"} from your peers</p>
          </div>
          {average && <strong className="practice-feedback-average">{average}<span>/5</span></strong>}
        </header>
        {reviews.length === 0 ? (
          <p className="practice-feedback-empty">Peer reviews will appear here as they are submitted.</p>
        ) : (
          <div className="practice-review-list">
            {reviews.map((review) => (
              <article className="practice-review-card" key={review.id}>
                <header>
                  <strong>{review.reviewerName}</strong>
                  <time dateTime={review.submittedAt}>
                    {new Date(review.submittedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  </time>
                </header>
                <div className="practice-review-scores">
                  {RATING_FIELDS.map(({ key, label }) => (
                    <span key={key}>{label} <strong>{review.ratings[key]}/5</strong></span>
                  ))}
                </div>
                {review.comment && <p>{review.comment}</p>}
              </article>
            ))}
          </div>
        )}
      </section>
    );
  }

  if (phase !== "complete" || isSpeaker) return null;

  return (
    <section className="practice-feedback practice-feedback-poll">
      <header className="practice-feedback-heading">
        <div>
          <span className="practice-feedback-eyebrow">SPEECH COMPLETE · PEER REVIEW</span>
          <h2>Review {speakerName || "the speaker"}</h2>
          {topic && <p className="practice-feedback-topic">{topic}</p>}
        </div>
      </header>
      <form onSubmit={submitReview}>
        <div className="practice-rating-fields">
          {RATING_FIELDS.map(({ key, label }) => (
            <fieldset key={key} className="practice-rating-field">
              <legend>{label}</legend>
              <div className="practice-rating-options" role="radiogroup" aria-label={label}>
                {[1, 2, 3, 4, 5].map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={ratings[key] === value}
                    className={ratings[key] === value ? "selected" : ""}
                    onClick={() => setRatings((current) => ({ ...current, [key]: value }))}
                  >
                    {value}
                  </button>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
        <label className="practice-review-comment">
          Optional comment
          <textarea
            value={comment}
            maxLength={500}
            rows={2}
            onChange={(event) => setComment(event.target.value)}
            placeholder="Share one helpful suggestion..."
          />
        </label>
        {myReview && <p className="practice-review-saved">Your review is saved. You can update it while the turn is active.</p>}
        {error && <p className="practice-error" role="alert">{error}</p>}
        <button
          className="practice-primary-button practice-review-submit"
          disabled={isSaving || !socket.connected}
          type="submit"
        >
          {isSaving ? "Saving..." : myReview ? "Update review" : "Submit review"}
        </button>
      </form>
    </section>
  );
}
