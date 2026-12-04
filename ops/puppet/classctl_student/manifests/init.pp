class classctl_student (
  Pattern[/\A[0-9a-f]{40}\z/] $revision,
) {
  classctl_student::update { 'classctl':
    revision => $revision,
  }
}
