// Titre de section en texte normal (aucune apparition mot par mot).
// Un fragment marqué `em` est écrit en serif italique lime.

type Part = { t: string; em?: boolean };

export function SplitTitle({ parts }: { parts: Part[] }) {
  return (
    <>
      {parts.map((part, pi) =>
        part.em ? (
          <span key={pi} className="rv-em">
            {part.t}
          </span>
        ) : (
          part.t
        ),
      )}
    </>
  );
}
