package com.clusmanl.levoreminder;

import android.app.AlarmManager;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import com.capacitorjs.plugins.localnotifications.NotificationStorage;
import com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher;
import java.text.ParsePosition;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Bouton « Pris » d'une notification, traité sans ouvrir l'appli (l'intent est créé par le patch
 * patches/@capacitor+local-notifications+*.patch). Écrit la prise dans le stockage de l'appli puis
 * annule les relances restantes du jour.
 *
 * Contrat avec le JS :
 *  - stockage : SharedPreferences « CapacitorStorage », clé « levo-reminder-data » (repository.ts) ;
 *  - format de la prise : log[date] = { status: "taken", at: ISO } (stores/medications.ts) ;
 *  - ids de notification : numId * 100000 + (jour % 1000) * 100 + niveau (services/notifications.ts),
 *    donc les notifications d'un même jour vont de id - id % 100 à id - id % 100 + MAX_LEVEL.
 */
public class TakenActionReceiver extends BroadcastReceiver {

    private static final String PREFS_GROUP = "CapacitorStorage";
    private static final String PREFS_KEY = "levo-reminder-data";
    // LocalNotificationManager.NOTIFICATION_INTENT_KEY
    private static final String EXTRA_NOTIFICATION_ID = "LocalNotificationId";
    private static final Pattern DATE_KEY = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}$");
    private static final int MAX_LEVEL = 10; // MAX_REPEATS côté JS : rappel + 10 relances

    @Override
    public void onReceive(Context context, Intent intent) {
        // Tout est synchrone (SharedPreferences en commit(), annulations) : pas de goAsync().
        try {
            handle(context.getApplicationContext(), intent);
        } catch (Exception e) {
            // Aucune donnée de santé dans les journaux.
            android.util.Log.w("TakenActionReceiver", "Action Pris ignoree : " + e.getClass().getSimpleName());
        }
    }

    private void handle(Context context, Intent intent) throws Exception {
        String medId = intent.getStringExtra("medId");
        String date = intent.getStringExtra("date");
        int notificationId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, Integer.MIN_VALUE);
        if (medId == null || medId.isEmpty() || date == null || !isDateKey(date)) return;
        if (notificationId < 0) return; // inclut Integer.MIN_VALUE (extra absent)

        if (!recordTaken(context, medId, date)) return;
        cancelDay(context, notificationId - (notificationId % 100));
    }

    /** Équivalent de isDateKey (models/medication.ts) : format YYYY-MM-DD ET vrai jour du calendrier. */
    private static boolean isDateKey(String date) {
        if (!DATE_KEY.matcher(date).matches()) return false;
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        format.setLenient(false);
        return format.parse(date, new ParsePosition(0)) != null;
    }

    /** Écrit la prise ; false si le médicament est introuvable ou si les données sont illisibles. */
    private boolean recordTaken(Context context, String medId, String date) throws Exception {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_GROUP, Context.MODE_PRIVATE);
        String json = prefs.getString(PREFS_KEY, null);
        if (json == null) return false;

        JSONObject root = new JSONObject(json);
        JSONArray meds = root.optJSONArray("medications");
        if (meds == null) return false;

        for (int i = 0; i < meds.length(); i++) {
            JSONObject med = meds.optJSONObject(i);
            if (med == null || !medId.equals(med.optString("id", null))) continue;

            JSONObject log = med.optJSONObject("log");
            if (log == null) {
                log = new JSONObject();
                med.put("log", log);
            }
            // Entrée déjà présente (prise ou ignorée) : on n'écrase rien.
            if (!log.has(date)) {
                SimpleDateFormat iso = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
                iso.setTimeZone(TimeZone.getTimeZone("UTC"));
                JSONObject entry = new JSONObject();
                entry.put("status", "taken");
                entry.put("at", iso.format(new Date()));
                log.put(date, entry);
                // commit() : on est dans un receiver, le process peut être arrêté juste après.
                if (!prefs.edit().putString(PREFS_KEY, root.toString()).commit()) return false;
            }
            return true;
        }
        return false;
    }

    /**
     * Annule rappel et relances d'un jour : alarmes (même PendingIntent que le plugin), copies stockées
     * par le plugin (sinon restaurées au redémarrage) et notifications affichées.
     */
    private void cancelDay(Context context, int baseId) {
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        NotificationManager notificationManager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationStorage storage = new NotificationStorage(context);

        for (int level = 0; level <= MAX_LEVEL; level++) {
            int id = baseId + level;

            // Reproduit LocalNotificationManager.cancelTimerForNotification.
            int flags = PendingIntent.FLAG_NO_CREATE;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(context, id, new Intent(context, TimedNotificationPublisher.class), flags);
            if (pi != null) {
                alarmManager.cancel(pi);
                pi.cancel();
            }

            storage.deleteNotification(String.valueOf(id));
            notificationManager.cancel(id);
        }
    }
}
