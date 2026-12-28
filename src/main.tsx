import ReactDOM from "react-dom/client";
import App from "./App";

// No StrictMode: its development double-mount would start/stop the embedded
// player and subtitle jobs twice for every playback session.
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<App />);
