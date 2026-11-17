{% if multiple %}{{ prompts | length }} scheduled tasks fired. These are system notifications, not user messages; act on them now that the current step has completed.
{% else %}A scheduled task fired. This is a system notification, not a user message; act on it now that the current step has completed.
{% endif %}
{% for prompt in prompts %}
<scheduled-task>
{{ prompt }}
</scheduled-task>

{% endfor %}
