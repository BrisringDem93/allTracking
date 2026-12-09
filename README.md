# allTracking

- **WordPress:** il plugin esistente resta nella radice, senza modifiche alla sua struttura. Installazione e configurazione: [README.txt](README.txt).
- **Astro:** integrazione riutilizzabile separata. Con l'opzione `tracking` funziona appena installata: crea da sola le rotte di consenso ed eventi e invia a n8n/Meta gli stessi eventi server di WordPress (serve un adapter: Node, Vercel, Netlify o Cloudflare). Include anche popup diagnostico, guard cookie ed editor impostazioni. Istruzioni: [astro/README.md](astro/README.md).

I due pacchetti non vanno installati insieme sullo stesso frontend. Entrambi vivono su `main`: il plugin WordPress nella radice, il pacchetto Astro nella cartella `astro/` con versione e changelog propri ([astro/CHANGELOG.md](astro/CHANGELOG.md)). Il pacchetto Astro non è pubblicato su npm e non installa un CRM o un CMS.
