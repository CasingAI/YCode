package com.ycode.phonekeeper;
import android.app.Notification;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.util.Log;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 通知使用权监听：授予"通知使用权"后由系统绑定，供 45882 通知服务按需读取
 * 当前挂着的通知并执行清除。这与小米互联的锁屏通知同步（仅息屏时推送）完全
 * 无关，是 AI 随用随查的本地通道。
 *
 * 进程内单例登记：保活服务与监听服务同进程，NotificationServer 通过
 * {@link #connected()} 拿到已连接的监听实例；未授予使用权或被系统解绑时为
 * null，服务器据此回复 ERR no_listener。
 */
public class NotifListenerService extends NotificationListenerService {
  private static final String TAG = "YCodeNotifListener";
  /** 单条文本字段截断上限，保证回包体积有界（正文可能包含长消息）。 */
  static final int MAX_TEXT_CHARS = 500;
  /** 一次快照返回的通知条数上限（按到达时间从新到旧保留）。 */
  static final int MAX_NOTIFICATIONS = 100;

  private static volatile NotifListenerService connectedInstance = null;
  private final Map<String, String> labelCache = new HashMap<String, String>();

  static void setConnected(NotifListenerService service) {
    connectedInstance = service;
  }

  /** 只有仍是当前连接实例时才清除，避免旧实例销毁时清掉新实例的登记。 */
  static void clearConnected(NotifListenerService service) {
    if (connectedInstance == service) {
      connectedInstance = null;
    }
  }

  /** 当前已连接的监听实例；未授予通知使用权或已被系统解绑时返回 null。 */
  static NotifListenerService connected() {
    return connectedInstance;
  }

  @Override public void onListenerConnected() {
    super.onListenerConnected();
    setConnected(this);
    Log.i(TAG, "notification listener connected");
  }

  @Override public boolean onUnbind(android.content.Intent intent) {
    clearConnected(this);
    return super.onUnbind(intent);
  }

  @Override public void onDestroy() {
    clearConnected(this);
    super.onDestroy();
  }

  @Override public void onNotificationPosted(StatusBarNotification sbn) {
    // 快照按需读取（getActiveNotifications），不需要逐条缓存。
  }

  @Override public void onNotificationRemoved(StatusBarNotification sbn) {
    // 同上；清除与消失都反映在下一次快照里。
  }

  /**
   * 当前通知快照：按系统记录的到达时间（getPostTime，应用改不了）从新到旧排序，
   * 超出上限时丢弃最旧的。postTime 是通知真实推送/更新时刻；when 是应用自己
   * 声明的展示时间（可能是事件时间等其他语义），两者都返回并分开命名。
   */
  synchronized JSONObject snapshotJson() throws Exception {
    JSONArray arr = new JSONArray();
    StatusBarNotification[] actives = getActiveNotifications();
    List<StatusBarNotification> list = new ArrayList<StatusBarNotification>();
    if (actives != null) {
      Collections.addAll(list, actives);
    }
    Collections.sort(list, new Comparator<StatusBarNotification>() {
      @Override public int compare(StatusBarNotification a, StatusBarNotification b) {
        long diff = b.getPostTime() - a.getPostTime();
        return diff > 0 ? 1 : (diff < 0 ? -1 : 0);
      }
    });
    if (list.size() > MAX_NOTIFICATIONS) {
      list.subList(MAX_NOTIFICATIONS, list.size()).clear();
    }
    PackageManager pm = getPackageManager();
    for (StatusBarNotification sbn : list) {
      arr.put(entryJson(pm, sbn));
    }
    return new JSONObject().put("notifications", arr);
  }

  /**
   * 清除一批通知：返回实际取消数量与清不掉的清单（前台常驻、进行中下载等
   * 系统标记不可清除的通知，与用户手动划不掉的范围一致）。key 必须来自当前
   * 快照，避免凭空清除或清除到不属于当前列表的通知。
   */
  synchronized JSONObject clearByKey(String key) throws Exception {
    StatusBarNotification target = findActive(key);
    if (target == null) return null;
    if (!target.isClearable()) {
      return resultJson(0, skippedJson(target, "ongoing"));
    }
    // cancelNotification 无返回值（异步生效）；此处只负责发起，结果反映在下一次快照。
    cancelNotification(key);
    return resultJson(1, new JSONArray());
  }

  /** 清除一个应用的全部可清除通知。 */
  synchronized JSONObject clearByPackage(String pkg) throws Exception {
    JSONArray skipped = new JSONArray();
    int cleared = 0;
    for (StatusBarNotification sbn : activeList()) {
      if (!pkg.equals(sbn.getPackageName())) continue;
      if (!sbn.isClearable()) {
        skipped.put(skippedJson(sbn, "ongoing"));
        continue;
      }
      // cancelNotification 无返回值（异步生效）；此处只负责发起，结果反映在下一次快照。
      cancelNotification(sbn.getKey());
      cleared++;
    }
    return resultJson(cleared, skipped);
  }

  /** 清除全部可清除通知（所有应用）。 */
  synchronized JSONObject clearAll() throws Exception {
    JSONArray skipped = new JSONArray();
    int cleared = 0;
    for (StatusBarNotification sbn : activeList()) {
      if (!sbn.isClearable()) {
        skipped.put(skippedJson(sbn, "ongoing"));
        continue;
      }
      cancelNotification(sbn.getKey());
      cleared++;
    }
    return resultJson(cleared, skipped);
  }

  private List<StatusBarNotification> activeList() {
    List<StatusBarNotification> list = new ArrayList<StatusBarNotification>();
    StatusBarNotification[] actives = getActiveNotifications();
    if (actives != null) Collections.addAll(list, actives);
    return list;
  }

  private StatusBarNotification findActive(String key) {
    for (StatusBarNotification sbn : activeList()) {
      if (key.equals(sbn.getKey())) return sbn;
    }
    return null;
  }

  private static JSONObject resultJson(int cleared, JSONArray skipped) throws Exception {
    return new JSONObject().put("cleared", cleared).put("skipped", skipped);
  }

  private static JSONArray skippedJson(StatusBarNotification sbn, String reason) throws Exception {
    return new JSONArray().put(new JSONObject()
        .put("key", sbn.getKey())
        .put("package", sbn.getPackageName())
        .put("reason", reason));
  }

  private JSONObject entryJson(PackageManager pm, StatusBarNotification sbn) throws Exception {
    Notification n = sbn.getNotification();
    JSONObject obj = new JSONObject();
    obj.put("package", sbn.getPackageName());
    obj.put("app_name", appLabel(pm, sbn.getPackageName()));
    obj.put("key", sbn.getKey());
    obj.put("id", sbn.getId());
    obj.put("title", truncate(charSequence(n.extras.getCharSequence(Notification.EXTRA_TITLE))));
    obj.put("text", truncate(charSequence(n.extras.getCharSequence(Notification.EXTRA_TEXT))));
    obj.put("sub_text", truncate(charSequence(n.extras.getCharSequence(Notification.EXTRA_SUB_TEXT))));
    obj.put("big_text", truncate(charSequence(n.extras.getCharSequence(Notification.EXTRA_BIG_TEXT))));
    obj.put("post_time", sbn.getPostTime());
    obj.put("when", n.when);
    obj.put("clearable", sbn.isClearable());
    return obj;
  }

  private String appLabel(PackageManager pm, String pkg) {
    synchronized (labelCache) {
      String cached = labelCache.get(pkg);
      if (cached != null) return cached;
    }
    String label = pkg;
    try {
      ApplicationInfo info = pm.getApplicationInfo(pkg, 0);
      CharSequence cs = pm.getApplicationLabel(info);
      if (cs != null && cs.length() > 0) label = cs.toString();
    } catch (Throwable t) {
      // 已卸载或查询失败时用包名兜底，不影响其余条目。
    }
    synchronized (labelCache) {
      // 只缓存成功查询到的真实显示名；失败结果不缓存，下次重试。
      if (label != null && !label.equals(pkg)) labelCache.put(pkg, label);
      else if (labelCache.size() > 256) labelCache.clear();
    }
    return label;
  }

  private static String charSequence(CharSequence cs) {
    return cs == null ? "" : cs.toString();
  }

  private static String truncate(String value) {
    if (value == null) return "";
    if (value.length() <= MAX_TEXT_CHARS) return value;
    return value.substring(0, MAX_TEXT_CHARS);
  }
}
