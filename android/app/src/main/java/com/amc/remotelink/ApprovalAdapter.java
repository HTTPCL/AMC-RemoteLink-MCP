package com.amc.remotelink;

import android.graphics.drawable.GradientDrawable;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** 待审批 / 历史列表适配器。 */
public class ApprovalAdapter extends RecyclerView.Adapter<ApprovalAdapter.Holder> {
    public interface Listener {
        void onItemClick(JSONObject item);
    }

    private final List<JSONObject> items = new ArrayList<>();
    private final Listener listener;

    public ApprovalAdapter(Listener listener) {
        this.listener = listener;
    }

    public void submit(List<JSONObject> list) {
        items.clear();
        if (list != null) {
            items.addAll(list);
        }
        notifyDataSetChanged();
    }

    @NonNull
    @Override
    public Holder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        View view = LayoutInflater.from(parent.getContext()).inflate(R.layout.item_approval, parent, false);
        return new Holder(view);
    }

    @Override
    public void onBindViewHolder(@NonNull Holder holder, int position) {
        final JSONObject item = items.get(position);
        holder.tvTitle.setText(item.optString("title", "操作请求"));
        String status = item.optString("approvalStatus", "pending");
        Ui.styleBadge(holder.tvBadge, status);
        int color = Ui.statusColor(status);
        GradientDrawable bar = new GradientDrawable();
        bar.setCornerRadius(Ui.dp(holder.itemView.getContext(), 4));
        bar.setColor(color);
        holder.statusBar.setBackground(bar);

        String source = Ui.sourceLabel(item.optString("kind", ""));
        String agent = item.optString("agent", "");
        String time = Ui.formatTime(item.optLong("createdAt", 0));
        StringBuilder meta = new StringBuilder();
        meta.append(source);
        if (!agent.isEmpty()) {
            meta.append(" · ").append(agent);
        }
        meta.append(" · ").append(time);
        holder.tvMeta.setText(meta.toString());

        String target = item.optString("target", "");
        if (target.isEmpty()) {
            holder.tvTarget.setVisibility(View.GONE);
        } else {
            holder.tvTarget.setVisibility(View.VISIBLE);
            holder.tvTarget.setText(target);
        }

        JSONObject ai = item.optJSONObject("aiReview");
        if (ai == null) {
            holder.tvAi.setVisibility(View.GONE);
        } else {
            holder.tvAi.setVisibility(View.VISIBLE);
            holder.tvAi.setText("AI 审核：" + Ui.aiReviewSummary(ai));
            String aiStatus = ai.optString("status", "");
            int aiColor;
            if ("flagged".equals(aiStatus) || "error".equals(aiStatus)) {
                aiColor = Ui.COLOR_WARN;
            } else if ("allowed".equals(aiStatus)) {
                aiColor = Ui.COLOR_OK;
            } else {
                aiColor = Ui.COLOR_MUTED;
            }
            holder.tvAi.setTextColor(aiColor);
        }
        holder.itemView.setOnClickListener(view -> listener.onItemClick(item));
    }

    @Override
    public int getItemCount() {
        return items.size();
    }

    static class Holder extends RecyclerView.ViewHolder {
        final View statusBar;
        final TextView tvTitle;
        final TextView tvBadge;
        final TextView tvMeta;
        final TextView tvTarget;
        final TextView tvAi;

        Holder(@NonNull View itemView) {
            super(itemView);
            statusBar = itemView.findViewById(R.id.statusBar);
            tvTitle = itemView.findViewById(R.id.tvTitle);
            tvBadge = itemView.findViewById(R.id.tvBadge);
            tvMeta = itemView.findViewById(R.id.tvMeta);
            tvTarget = itemView.findViewById(R.id.tvTarget);
            tvAi = itemView.findViewById(R.id.tvAi);
        }
    }
}
