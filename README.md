# allTracking

- **WordPress:** il plugin esistente resta nella radice, senza modifiche alla sua struttura. Installazione e configurazione: [README.txt](README.txt).
- **Astro:** integrazione riutilizzabile separata, runtime consenso/attribuzione/conversioni confermate, popup diagnostico, guard cookie e editor impostazioni con esportazione JSON; istruzioni backend: [astro/README.md](astro/README.md).

I due pacchetti non vanno installati insieme sullo stesso frontend. Entrambi vivono su `main`: il plugin WordPress nella radice, il pacchetto Astro nella cartella `astro/` con versione e changelog propri ([astro/CHANGELOG.md](astro/CHANGELOG.md)). Il pacchetto Astro non è pubblicato su npm e non installa automaticamente un backend, un CRM o un CMS.
