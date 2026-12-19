// The form calls this interface. A future adapter can load server-owned
// slots and return an acceptance result without changing the dialog states.
export function demoBooking(settings) {
  const localDate = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
  });
  return {
    enabled: settings.enabled,
    today: () => localDate.format(new Date()),
    slots(date) {
      const day = new Date(date + "T12:00Z").getUTCDay();
      const start = day >= 1 && day <= 5 ? settings.weekday : settings.weekend;
      const times = [];
      for (let hour = start; hour < settings.end; hour++) {
        for (const minute of settings.minutes) {
          const value =
            String(hour).padStart(2, "0") +
            ":" +
            String(minute).padStart(2, "0");
          if (new Date(date + "T" + value + "+03:00") > new Date())
            times.push(value);
        }
      }
      return times;
    },
    submit(signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const abort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve(navigator.onLine ? "received" : "failed");
        }, 1100);
        signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
}
