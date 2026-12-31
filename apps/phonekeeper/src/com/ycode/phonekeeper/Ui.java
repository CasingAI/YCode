package com.ycode.phonekeeper;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.CompoundButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toolbar;

/** 主页与各子页共用的深色样式与基础控件构建工具。 */
final class Ui {
  static final int BG = Color.rgb(16, 18, 23);
  static final int CARD = Color.rgb(27, 31, 39);
  static final int CARD_STROKE = Color.rgb(42, 48, 60);
  static final int TEXT = Color.rgb(238, 241, 247);
  static final int MUTED = Color.rgb(143, 152, 166);
  static final int ACCENT = Color.rgb(92, 156, 255);
  static final int OK = Color.rgb(112, 219, 160);
  static final int WARN = Color.rgb(255, 179, 92);
  static final int DIVIDER = Color.rgb(46, 52, 64);
  static final int SWITCH_TRACK = Color.rgb(62, 76, 98);
  static final int ROW_BG = Color.rgb(34, 39, 49);

  private Ui() {}

  static int dp(Context context, int v) {
    return (int) (v * context.getResources().getDisplayMetrics().density + 0.5f);
  }

  static GradientDrawable rounded(Context context, int color, int radiusDp) {
    GradientDrawable bg = new GradientDrawable();
    bg.setColor(color);
    bg.setCornerRadius(dp(context, radiusDp));
    return bg;
  }

  /**
   * 子页通用骨架：标准 Toolbar（固定顶部、带系统返回箭头与标题）+ 下方深色 ScrollView 内容容器。
   * 返回箭头调用 activity.finish()，与系统返回键行为一致。
   */
  static LinearLayout pageContent(final Activity activity, String title) {
    LinearLayout frame = new LinearLayout(activity);
    frame.setOrientation(LinearLayout.VERTICAL);
    frame.setBackgroundColor(BG);

    Toolbar toolbar = new Toolbar(activity);
    toolbar.setTitle(title);
    toolbar.setTitleTextColor(TEXT);
    toolbar.setBackgroundColor(BG);
    toolbar.setElevation(0);
    TypedValue indicator = new TypedValue();
    if (activity.getTheme().resolveAttribute(android.R.attr.homeAsUpIndicator, indicator, true)
        && indicator.resourceId != 0) {
      toolbar.setNavigationIcon(indicator.resourceId);
    }
    toolbar.setNavigationOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) { activity.finish(); }
    });
    frame.addView(toolbar, new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, dp(activity, 56)));

    View divider = new View(activity);
    divider.setBackgroundColor(CARD_STROKE);
    frame.addView(divider, new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, dp(activity, 1)));

    ScrollView scroll = new ScrollView(activity);
    scroll.setBackgroundColor(BG);
    scroll.setFillViewport(true);
    LinearLayout root = new LinearLayout(activity);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setPadding(dp(activity, 18), dp(activity, 16), dp(activity, 18), dp(activity, 28));
    scroll.addView(root);
    frame.addView(scroll, new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
    activity.setContentView(frame);
    return root;
  }

  static LinearLayout card(Context context) {
    LinearLayout card = new LinearLayout(context);
    card.setOrientation(LinearLayout.VERTICAL);
    card.setPadding(dp(context, 16), dp(context, 15), dp(context, 16), dp(context, 15));
    GradientDrawable bg = rounded(context, CARD, 16);
    bg.setStroke(dp(context, 1), CARD_STROKE);
    card.setBackground(bg);
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.bottomMargin = dp(context, 14);
    card.setLayoutParams(lp);
    return card;
  }

  static TextView cardTitle(Context context, String text) {
    TextView view = new TextView(context);
    view.setText(text);
    view.setTextColor(TEXT);
    view.setTextSize(17);
    view.setTypeface(Typeface.DEFAULT_BOLD);
    return view;
  }

  static TextView statusLine(Context context) {
    TextView view = new TextView(context);
    view.setTextSize(14);
    view.setPadding(0, dp(context, 6), 0, 0);
    return view;
  }

  static TextView body(Context context, String text, int topPaddingDp) {
    TextView view = new TextView(context);
    view.setText(text);
    view.setTextColor(MUTED);
    view.setTextSize(13);
    view.setLineSpacing(dp(context, 2), 1f);
    view.setPadding(0, dp(context, topPaddingDp), 0, 0);
    return view;
  }

  static TextView percentLabel(Context context) {
    TextView view = new TextView(context);
    view.setTextColor(ACCENT);
    view.setTextSize(14);
    view.setGravity(Gravity.END);
    return view;
  }

  static Switch styledSwitch(Context context, String label) {
    Switch view = new Switch(context);
    view.setText(label);
    view.setTextColor(TEXT);
    view.setTextSize(16);
    view.setPadding(0, dp(context, 14), 0, dp(context, 4));
    view.setThumbTintList(android.content.res.ColorStateList.valueOf(ACCENT));
    view.setTrackTintList(android.content.res.ColorStateList.valueOf(SWITCH_TRACK));
    return view;
  }

  static SeekBar seekBar(Context context) {
    SeekBar bar = new SeekBar(context);
    bar.setMax(100);
    bar.setProgressTintList(android.content.res.ColorStateList.valueOf(ACCENT));
    bar.setThumbTintList(android.content.res.ColorStateList.valueOf(ACCENT));
    bar.setPadding(0, dp(context, 4), 0, dp(context, 4));
    return bar;
  }

  static View divider(Context context) {
    View divider = new View(context);
    divider.setBackgroundColor(DIVIDER);
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, dp(context, 1));
    lp.topMargin = dp(context, 14);
    lp.bottomMargin = dp(context, 6);
    divider.setLayoutParams(lp);
    return divider;
  }

  static Button actionButton(Context context, String text, int bgColorDp) {
    Button button = new Button(context);
    button.setText(text);
    button.setAllCaps(false);
    button.setTextColor(TEXT);
    button.setTextSize(14);
    button.setBackground(rounded(context, bgColorDp, 10));
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.topMargin = dp(context, 12);
    button.setLayoutParams(lp);
    return button;
  }

  /** 主页入口行：左侧标题与实时摘要，右侧箭头，整行点击打开对应子页。 */
  static LinearLayout entryRow(Context context, String title, String summary, View.OnClickListener onClick) {
    LinearLayout row = new LinearLayout(context);
    row.setOrientation(LinearLayout.HORIZONTAL);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(dp(context, 14), dp(context, 13), dp(context, 12), dp(context, 13));
    row.setBackground(rounded(context, ROW_BG, 10));
    row.setOnClickListener(onClick);
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.bottomMargin = dp(context, 8);
    row.setLayoutParams(lp);

    LinearLayout left = new LinearLayout(context);
    left.setOrientation(LinearLayout.VERTICAL);
    left.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
    TextView t = new TextView(context);
    t.setText(title);
    t.setTextColor(TEXT);
    t.setTextSize(16);
    left.addView(t);
    TextView s = new TextView(context);
    s.setText(summary);
    s.setTextColor(MUTED);
    s.setTextSize(12);
    s.setPadding(0, dp(context, 2), 0, 0);
    left.addView(s);
    row.addView(left);

    TextView arrow = new TextView(context);
    arrow.setText("›");
    arrow.setTextColor(MUTED);
    arrow.setTextSize(20);
    arrow.setPadding(dp(context, 8), 0, 0, 0);
    row.addView(arrow);
    return row;
  }

  /** 让入口行摘要可以在刷新时更新文字与颜色；返回摘要 TextView。 */
  static TextView entrySummary(LinearLayout row) {
    LinearLayout left = (LinearLayout) row.getChildAt(0);
    return (TextView) left.getChildAt(1);
  }

  static void switchStyle(CompoundButton view) { /* 保留给旧调用 */ }
}
