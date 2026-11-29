import { createApp } from 'vue'
import App from './App.vue'
import router from './router';
import { IonicVue } from '@ionic/vue';
import '@ionic/vue/css/core.css';
import '@ionic/vue/css/normalize.css';
import '@ionic/vue/css/structure.css';
import '@ionic/vue/css/typography.css';
import '@ionic/vue/css/padding.css';
import '@ionic/vue/css/float-elements.css';
import '@ionic/vue/css/text-alignment.css';
import '@ionic/vue/css/text-transformation.css';
import '@ionic/vue/css/flex-utils.css';
import '@ionic/vue/css/display.css';
import './theme/variables.css';
import './theme/overrides.css';

import { useMedications } from './stores/medications';
import { initNotifications } from './services/notifications';
import { createNotificationHandlers } from './services/notificationHandlers';
import { hideNavigationBar } from './services/systemBars';
import { locale } from './i18n';

document.documentElement.lang = locale;

const app = createApp(App)
  .use(IonicVue)
  .use(router);

const store = useMedications();
const { onOpen, onTaken } = createNotificationHandlers(store, (path) => router.push(path));

(async () => {
  // L'appli doit se monter même si le stockage ou les notifications échouent.
  try {
    await store.init();
  } catch (e) {
    console.error(e);
  }
  try {
    await initNotifications(
      onOpen,
      // Retour au premier plan → barre de navigation re-masquée, données relues (le bouton « Pris »
      // a pu écrire en arrière-plan) puis notifications replanifiées.
      () => {
        hideNavigationBar();
        store.reload().catch(console.error);
      },
      onTaken,
    );
  } catch (e) {
    console.error(e);
  }
  await router.isReady();
  app.mount('#app');
  hideNavigationBar();
})();
