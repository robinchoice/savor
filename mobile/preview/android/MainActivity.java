package org.pleasance.preview;

import android.app.Activity;
import android.os.Bundle;
import android.widget.*;
import java.util.Locale;

public class MainActivity extends Activity {
    int taps;
    public void onCreate(Bundle state) {
        super.onCreate(state);
        boolean de = Locale.getDefault().getLanguage().equals("de");
        ScrollView scroll = new ScrollView(this);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(40, 100, 40, 40);
        Button button = new Button(this);
        String label = de ? "Tippen" : "Tap";
        button.setText(label);
        button.setOnClickListener(v -> button.setText(label + " · " + ++taps));
        list.addView(button);
        EditText text = new EditText(this);
        text.setHint(de ? "Name eingeben" : "Enter name");
        list.addView(text);
        for (int i = 1; i <= 50; i++) {
            TextView row = new TextView(this);
            row.setText("Android · " + i);
            row.setTextSize(22);
            row.setPadding(0, 40, 0, 40);
            list.addView(row);
        }
        scroll.addView(list);
        setContentView(scroll);
    }
}
