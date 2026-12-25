package app.roost;

import android.webkit.ValueCallback;

/** Top-level + raw type: d8 (build-tools 34) NPEs on the generic
 *  bridge method of ValueCallback<String> compiled by JDK 21. */
@SuppressWarnings({"rawtypes", "unchecked"})
class BackCallback implements ValueCallback {
    private final MainActivity activity;
    BackCallback(MainActivity activity) { this.activity = activity; }
    @Override public void onReceiveValue(Object value) {
        activity.finishIfNotHandled(value == null ? null : value.toString());
    }
}
