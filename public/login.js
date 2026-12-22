(() => {
  const $ = (s) => document.querySelector(s);
  const form = $("#form");
  const input = $("#password");
  const button = $("#submit");
  const error = $("#error");
  const next = new URLSearchParams(location.search).get("next");

  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/api/")) {
    // Sunucu zaten güvenli olmayan hedefleri temizliyor; istemci tarafı da yedek.
  }
  input.focus();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.textContent = "";
    button.disabled = true;
    button.textContent = "Giriş yapılıyor…";
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: input.value, next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Giriş başarısız");
      const target = typeof data.next === "string" && data.next.startsWith("/")
        && !data.next.startsWith("//") && !data.next.startsWith("/api/")
        ? data.next : "/";
      location.assign(target);
    } catch (err) {
      error.textContent = err.message || "Giriş başarısız";
      input.select();
    } finally {
      button.disabled = false;
      button.textContent = "🔐 Giriş yap";
    }
  });
})();
