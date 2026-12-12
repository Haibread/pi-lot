// The call page: joins the LiveKit room named in the token, with the microphone
// on, and plays what the voice agent says. The token and the server URL come in
// the URL's fragment, which the browser never sends to a server.

const params = new URLSearchParams(location.hash.slice(1));
const token = params.get("token");
const url = params.get("url");
const status = document.getElementById("status");
const button = document.getElementById("call");
const audio = document.getElementById("audio");
let room = null;

function show(text) {
  status.textContent = text;
}

async function start() {
  button.disabled = true;
  show("Connecting…");
  room = new LivekitClient.Room({ adaptiveStream: true, dynacast: true });
  room.on(LivekitClient.RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === "audio") {
      audio.appendChild(track.attach());
    }
  });
  room.on(LivekitClient.RoomEvent.TrackUnsubscribed, (track) => {
    for (const element of track.detach()) {
      element.remove();
    }
  });
  room.on(LivekitClient.RoomEvent.Disconnected, () => {
    room = null;
    button.textContent = "Call";
    button.classList.remove("active");
    button.disabled = false;
    show("Call ended");
  });
  try {
    await room.connect(url, token);
    await room.localParticipant.setMicrophoneEnabled(true);
    await room.startAudio();
  } catch (error) {
    await room?.disconnect();
    room = null;
    button.disabled = false;
    show(
      `Could not connect: ${error.message}. Run task voice:call for a new link.`,
    );
    return;
  }
  button.textContent = "Hang up";
  button.classList.add("active");
  button.disabled = false;
  show("On call");
}

button.addEventListener("click", () => {
  if (room) {
    room.disconnect();
  } else {
    start();
  }
});

if (token && url) {
  history.replaceState(null, "", location.pathname);
  button.disabled = false;
} else {
  show("No call link: run task voice:call.");
}
