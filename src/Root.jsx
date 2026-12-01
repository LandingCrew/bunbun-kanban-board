import { useEffect, useState } from "react";
import App from "./App.jsx";
import { GlobalContextProvider } from "./GlobalContext";
import { DEFAULT_NAMESPACE, namespaceFromHash } from "./boardData";

// Picks the board from the URL (#/<namespace>) and remounts everything when it changes.
export default function Root() {
  const [namespace, setNamespace] = useState(() => namespaceFromHash());

  useEffect(() => {
    const onHashChange = () => setNamespace(namespaceFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    document.title =
      namespace === DEFAULT_NAMESPACE ? 'Bunbun Board' : `${namespace} · Bunbun Board`;
  }, [namespace]);

  return (
    <GlobalContextProvider key={namespace} namespace={namespace}>
      <App />
    </GlobalContextProvider>
  );
}
