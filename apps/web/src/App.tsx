import { Home } from "./Home";
import { ResultsPage } from "./results/ResultsPage";
import { RoomPage } from "./room/RoomPage";
import { navigate, usePath } from "./router";
import { Logo } from "./ui";

export function App() {
  const path = usePath();
  const room = /^\/r\/([A-Za-z0-9]{6})$/.exec(path);
  const game = /^\/games\/([0-9a-f-]{36})$/.exec(path);
  return (
    <>
      <header className="app-header">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate("/");
          }}
        >
          <Logo />
        </a>
      </header>
      <main>
        {room ? (
          <RoomPage key={room[1]} code={room[1]!.toUpperCase()} />
        ) : game ? (
          <ResultsPage key={game[1]} completionId={game[1]!} />
        ) : (
          <Home />
        )}
      </main>
    </>
  );
}
